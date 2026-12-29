// Run execution: supervises an admitted run (diagnostics, phase runner, signals, deadline), hands it to the engine, and reports its outcome. Hides how a failed run's saved state is recovered and how the outcome becomes an exit code.
import { isRecord } from "./json-record.ts";
import { resolve } from "node:path";
import { writePublicationSummary } from "./actions-summary.ts";
import { composeRunRecord } from "./run-record.ts";
import { describeEndedRun } from "./cli-output.ts";
import { exitCodeOf, readRunOutcome } from "./run-outcome-read.ts";
import { runTask } from "./engine.ts";
import { errorExcerpt, errorMessageText } from "./error-output.ts";
import { executionRun } from "./execution-run.ts";
import {
  endedByThisRun,
  type SavedRecord,
  readSavedState,
  resolveRepositoryPath,
  type ExecutionDeps,
  type RunInputs,
  type RunRepositoryStart,
} from "./execution-inputs.ts";
import { checkCommitHooks, checkCommitMessage } from "./hook-gate.ts";
import { createRunStartTreeHook } from "./start-tree-hook.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import type { TitleCheck } from "./invalid-pr-title.ts";
import { hostGit, repositorySlug } from "./host-git.ts";
import { resolveCoordinatorRevision } from "./coordinator-revision.ts";
import {
  buildRunSummary,
  implementPhaseFacts,
  implementSummaryFacts,
  outcomeOf,
} from "./run-summary.ts";
import { createLangfuseObserver } from "./observation.ts";
import {
  createProcessDiagnostics,
  installProcessReporters,
} from "./process-diagnostics.ts";
import {
  publicationSummary,
  retainedPublicationCommit,
} from "./publication-summary.ts";
import { reportRequestRefusal } from "./request-refusal.ts";
import { RetryRefusal } from "./retry.ts";
import { savedRetryFacts } from "./retry-text.ts";
import type { RunAdmission } from "./run-admission.ts";
import {
  initializeRunRepository,
  reconcileRunRepository,
  reopenRunRepository,
} from "./run-repository.ts";
import { parseRecordedRunRepository } from "./saved-run-validation.ts";
import { runStorageDirectory } from "./run-storage-directory.ts";
import { issueActivity } from "./source-association-request.ts";
import { installRunAbort } from "./run-abort.ts";
function retryRefusalFacts(
  { code }: { code: string },
  taskId: string,
  runId: string | null,
  source: { repo: string; issue: number },
) {
  return { code, taskId, runId, ...source };
}

// The saved record of a task, or undefined when none exists or it cannot be read (not JSON, or of the wrong shape): a run that failed reports its own error, not the unreadable record's.
const readSavedStateOrNone = (stateDirectory: string, taskId: string) =>
  readSavedState(stateDirectory, taskId).catch(() => undefined);

// The unpublished report the engine kept in state (`report.ts`); a report in any other state prints nothing.
function printUnpublishedReport(report: unknown) {
  if (
    isRecord(report) &&
    report.status === "not-published" &&
    typeof report.body === "string"
  )
    console.log(`\n--- Run report (not published) ---\n\n${report.body}`);
}

// The run's hook gate and title check, which share one checkout of the starting commit set up with the recorded
// setup commands (the saved run's on a recovery).
function runStartTreeHooks({
  options,
  commands,
  resumePublication,
  savedExecution,
  diffBase,
  diagnosticsDirectory,
  writers,
}: {
  options: RunInputs["options"];
  commands: RunInputs["commands"];
  resumePublication: boolean;
  savedExecution: RunInputs["savedExecution"];
  diffBase: string | undefined;
  diagnosticsDirectory: string;
  writers: RunInputs["writers"];
}) {
  // `--repo` is resolved on first use: a run that never gates or checks a title needs none.
  let opened: ReturnType<typeof open> | undefined;
  function open() {
    const repositoryPath = resolveRepositoryPath(options);
    const hooks = createRunStartTreeHook({
      sourcePath: repositoryPath,
      setupCommands: stringsOf(
        resumePublication ? savedExecution?.setupCommands : commands.setup,
      ),
      diffBase,
      diagnosticsDirectory,
      secrets: writers?.secrets ?? (() => []),
      createSetupPreparer: privateGitSetup,
      git: hostGit,
    });
    return { repositoryPath, hooks };
  }
  return {
    close: async () => {
      await opened?.hooks.close();
    },
    hookGate:
      options.runner === "sandcastle"
        ? async (range: { base: string; head: string }) => {
            const { repositoryPath, hooks } = (opened ??= open());
            return checkCommitHooks({
              repositoryPath,
              ...range,
              startTreeHook: hooks.at(range.base),
            });
          }
        : undefined,
    checkTitle: (async (request) => {
      const { repositoryPath, hooks } = (opened ??= open());
      return checkCommitMessage({
        repositoryPath,
        base: request.startingCommit,
        message: request.title,
        startTreeHook: hooks.at(request.startingCommit),
      });
    }) satisfies TitleCheck,
  };
}

// The strings of a setup command list; none when it is absent or not a list.
function stringsOf(commands: unknown) {
  const strings: string[] = [];
  if (Array.isArray(commands))
    for (const command of commands)
      if (typeof command === "string") strings.push(command);
  return strings;
}

// The retry route's facts, when the ended record is a retry.
function retryFactsOf(state: SavedRecord) {
  return state.retryOf === undefined
    ? undefined
    : savedRetryFacts({
        ...state,
        retryOf: state.retryOf,
        runNumber: state.runNumber,
      });
}

// The commit a failed admission's retained publication holds; undefined when no record was read.
const retainedCommitOf = (saved: SavedRecord | undefined) =>
  saved ? retainedPublicationCommit(saved) : undefined;

// What a failed phase left in the run repository's task workspace, read from git: the head of the task ref and
// whether the worktree is dirty. The in-run retry of a transient fault repeats only a phase that left nothing.
function inspectTaskWorkspace(repository: unknown) {
  const { repositoryPath, taskRef, taskWorkspace } =
    parseRecordedRunRepository(repository);
  return {
    head: hostGit(repositoryPath, "rev-parse", taskRef),
    dirty:
      taskWorkspace !== undefined &&
      hostGit(
        taskWorkspace,
        "status",
        "--porcelain",
        "--untracked-files=all",
      ) !== "",
  };
}
// Recovery of a saved independent run reopens its recorded repository (never the source checkout).
const repositoryReopener =
  (resumePublication: boolean) => (metadata: unknown, retainedRef: unknown) =>
    resumePublication
      ? reopenRunRepository(metadata, {
          git: hostGit,
          retainedRef,
          restoreTaskRef: true,
        })
      : reconcileRunRepository(metadata, { git: hostGit });

// Three non-null assertions, links the types cannot express (a guard would be new behaviour):
// `savedExecution!.provider` (`Object.hasOwn(savedExecution ?? {}, ...)` holds only for a defined `savedExecution`), and
// `options.issue!` and `sourceIssue!` in a retry refusal (a retry is routed from `--issue`, which names the source issue).
export async function executeAdmittedRun(
  {
    task,
    savedPublication,
    resumePublication,
    retryEnded,
    startingCommit,
    sourceIssue,
    stateDirectory,
  }: RunAdmission,
  { options, commands, savedExecution, writers, ...inputs }: RunInputs,
  {
    createPhaseRunner,
    createActivityTracker,
    coordinatorIdentity,
    reportProcessLifecycle,
    hostAccess,
    summarizeInActions,
    setRequestSummary,
    writeRunRecord,
    timing,
  }: ExecutionDeps,
): Promise<number> {
  const diagnosticsDirectory = resolve(stateDirectory, "diagnostics", task.id);
  const lifecycle = createProcessDiagnostics({
    diagnosticsDirectory,
    taskId: task.id,
  });
  const revision = resolveCoordinatorRevision();
  // The run's summary: the saved state's phases, or none when the run never reached a saved state. Its target and
  // operation come from the request the run was admitted with, so a refused run names them too.
  const summaryFacts = implementSummaryFacts(
    options,
    sourceIssue,
    (repositoryPath) => {
      try {
        return repositorySlug(resolve(repositoryPath));
      } catch {
        return undefined;
      }
    },
  );
  const recordSummary = (saved?: unknown) =>
    lifecycle.recordSummary(() =>
      buildRunSummary({
        runId: lifecycle.runId,
        revision,
        ...summaryFacts,
        outcome: outcomeOf(saved),
        phases: implementPhaseFacts(saved),
        diagnosticsDirectory,
      }),
    );
  lifecycle.record("run-started", {
    ...revision,
    ...(options.actionsRun === undefined
      ? {}
      : { actionsRun: options.actionsRun }),
    runner: options.runner,
    modelSelection: options.modelSelection,
    model: options.runner === "sandcastle" ? options.model : null,
  });
  let phaseRunner;
  try {
    phaseRunner = await createPhaseRunner(
      options,
      task,
      stateDirectory,
      commands.checks,
      commands.setup,
      {
        runId: lifecycle.runId,
        checksOnly: resumePublication,
        retry: retryEnded,
        diffBase: inputs.diffBase,
      },
    );
  } catch (error) {
    lifecycle.record("cli-error", {
      name: error instanceof Error ? error.name : "Error",
      message: errorMessageText(error),
    });
    await recordSummary();
    throw error;
  }
  const removeUncaughtReporter = reportProcessLifecycle
    ? installProcessReporters((event, details) =>
        lifecycle.record(event, details),
      )
    : () => {};
  const abort = installRunAbort({
    deadlineMinutes: options.deadlineMinutes,
    onSignal: (signal) => lifecycle.record("signal-received", { signal }),
  });
  const deadlineAt = Date.now() + options.deadlineMinutes * 60_000;

  // One checkout of the starting commit, set up once, serves the gate and the title check (`start-tree-hook.ts`).
  const startTreeHooks = runStartTreeHooks({
    options,
    commands,
    resumePublication,
    savedExecution,
    diffBase: inputs.diffBase,
    diagnosticsDirectory,
    writers,
  });
  let state;
  let runError;
  try {
    state = await runTask(task, phaseRunner, stateDirectory, {
      coordinatorIdentity,
      signal: hostAccess
        ? AbortSignal.any([abort.signal, hostAccess.signal])
        : abort.signal,
      deadlineAt,
      resumeChecks: options.resumeChecks,
      resumePublication,
      retryEnded,
      startFromMain: startingCommit
        ? { repositoryPath: resolveRepositoryPath(options) }
        : undefined,
      reviewPullRequest: inputs.reviewPullRequest,
      ...(options.replay
        ? { replay: true, replayHead: options.replayHead }
        : {}),
      // The model's commits live in the run's repository: the engine's range names the independent one, otherwise
      // the source repository (a legacy run's Sandcastle worktrees share its object store).
      hookGate: startTreeHooks.hookGate,
      // Every new run (implementation, PR review, task file) executes every phase in an independent
      // repository pinned to the run's starting commit. Saved-run recovery reopens the recorded repository, and a
      // saved legacy run keeps its source-repository behavior.
      initializeRunRepository:
        options.runner === "sandcastle" &&
        !options.resumeChecks &&
        !resumePublication
          ? ({ startingCommit: pinned, taskId, record }: RunRepositoryStart) =>
              initializeRunRepository({
                sourcePath: resolveRepositoryPath(options),
                startingCommit: pinned,
                runId: lifecycle.runId,
                taskId,
                taskRef: `refs/heads/${options.branch}`,
                directory: runStorageDirectory({
                  stateDirectory,
                  taskId,
                  runId: lifecycle.runId,
                  retry: retryEnded,
                }),
                git: hostGit,
                record,
              })
          : undefined,
      reopenRunRepository: repositoryReopener(resumePublication),
      inspectTaskWorkspace,
      intervention: options.intervention,
      ...(writers
        ? {
            report: writers.report,
            publication: writers.publication && {
              ...writers.publication,
              checkTitle: startTreeHooks.checkTitle,
            },
            discussionReader: writers.discussionReader,
            writerIdentity: writers.identity,
          }
        : {}),
      // --no-writers: nothing is published; the report is kept in state and printed, identity recorded as none.
      ...((options.implementFromMain && options.noWriters) || options.replay
        ? { report: { local: true }, writerIdentity: { mode: "none" } }
        : {}),
      executionConfig: resumePublication
        ? savedExecution
        : {
            runner: options.runner,
            ...(options.resumeChecks &&
            Object.hasOwn(savedExecution ?? {}, "provider")
              ? { provider: savedExecution!.provider }
              : {}),
            ...(!options.resumeChecks ||
            Object.hasOwn(savedExecution ?? {}, "modelSelection")
              ? { modelSelection: options.modelSelection }
              : {}),
            ...(options.modelSelectionSource
              ? { modelSelectionSource: options.modelSelectionSource }
              : {}),
            model: options.runner === "sandcastle" ? options.model : null,
            authDirectory:
              options.runner === "sandcastle" && options.codexHome
                ? resolve(options.codexHome)
                : null,
            repositoryPath: options.repositoryPath ?? null,
            branch: options.branch ?? null,
            checkCommands: commands.checks,
            setupCommands: commands.setup,
            factoryConfigCommit: commands.commit,
            ...(commands.handoff ? { handoff: commands.handoff } : {}),
            deadlineMinutes: options.deadlineMinutes,
          },
      diagnosticsRunId: lifecycle.runId,
      timing,
      observer: createLangfuseObserver({
        diagnostic: (message) => console.error(message),
      }),
      modelSelection: options.modelSelection,
      activity: issueActivity({
        options,
        writers,
        sourceIssue,
        createActivityTracker,
      }),
    });
  } catch (error) {
    runError = error;
    lifecycle.record("run-error", {
      name: error instanceof Error ? error.name : "Error",
      message: errorExcerpt(errorMessageText(error)),
    });
    if (retryEnded && error instanceof RetryRefusal) {
      setRequestSummary({ route: "refuse", code: error.code });
      // The saved record a lease-time refusal names is read again: it is the one that changed under the request.
      const refusedRun = await readSavedState(stateDirectory, task.id)
        .then((record) => executionRun(record ?? {}, task.id).runId)
        .catch(() => null);
      await reportRequestRefusal(
        retryRefusalFacts(error, task.id, refusedRun, {
          repo: sourceIssue!.repo,
          issue: options.issue!,
        }),
        async () => writers?.tracker,
      );
      throw error;
    }
    // The engine persists a failed state before rethrowing, and links this invocation's run id into it once it has
    // accepted the record. A saved record that does not name this run id belongs to another execution (for example one
    // the engine refused to touch because it already exists): it is never printed as this attempt's result. Without
    // a record for this execution (a lease conflict, a refusal) only the error is printed.
    const saved = await readSavedStateOrNone(stateDirectory, task.id);
    state = endedByThisRun(saved, lifecycle.runId);
    if (!state) {
      lifecycle.record("cli-error", {
        name: error instanceof Error ? error.name : "Error",
        message: errorMessageText(error),
      });
      await recordSummary();
      if (summarizeInActions)
        await writePublicationSummary({
          taskId: task.id,
          state: savedPublication,
          stoppedAt: "run admission",
          recoverability: retainedCommitOf(savedPublication),
          next: "Inspect the coordinator log and saved run on the factory host before submitting another request.",
        });
      throw error;
    }
  } finally {
    abort.dispose();
    removeUncaughtReporter();
    await startTreeHooks.close();
  }
  const retryFacts = retryEnded ? retryFactsOf(state) : undefined;
  if (retryFacts) setRequestSummary({ route: "retry", ...retryFacts });
  console.log(
    JSON.stringify(
      describeEndedRun({
        state,
        stateDirectory,
        options,
        runId: lifecycle.runId,
      }),
      null,
      2,
    ),
  );
  printUnpublishedReport(state.report);
  if (runError) {
    console.error(errorMessageText(runError));
  }
  if (summarizeInActions)
    await writePublicationSummary({
      taskId: task.id,
      state,
      ...publicationSummary(state),
      stopReason: hostAccess?.signal.reason,
    });
  await writeRunRecord(composeRunRecord(state, { runId: lifecycle.runId }));
  const outcomeExit = exitCodeOf(readRunOutcome(state));
  const exitCode = runError
    ? outcomeExit || 1
    : outcomeExit || (state.publicationNeedsAttention ? 1 : 0);
  lifecycle.record("run-ended", {
    exitCode,
    status: state.status,
    phase: state.currentPhase ?? null,
  });
  await recordSummary(state);
  return exitCode;
}
