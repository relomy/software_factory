// Run execution: supervises an admitted run (diagnostics, phase runner, signals, deadline), hands it to the engine, and reports its outcome. Hides how a failed run's saved state is recovered and how the outcome becomes an exit code.
import { resolve } from "node:path";
import { writePublicationSummary } from "./actions-summary.ts";
import { composeRunRecord } from "./run-record.ts";
import { describeEndedRun } from "./cli-output.ts";
import { exitCodeOf, readRunOutcome } from "./run-outcome-read.ts";
import { runTask } from "./engine.ts";
import { errorExcerpt, errorMessageText } from "./error-output.ts";
import { executionRun } from "./execution-run.ts";
import {
  readSavedState,
  resolveRepositoryPath,
  type ExecutionDeps,
  type RunInputs,
  type RunRepositoryStart,
} from "./execution-inputs.ts";
import { checkCommitHooks, checkCommitMessage } from "./hook-gate.ts";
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
import { withStopCode } from "./stop-code.ts";
// The receiver's Actions run, as the optional `actionsRun` of run-started: both values must be positive safe integers.
function actionsRunFacts({
  actionsRunId,
  actionsRunAttempt,
}: {
  actionsRunId?: string;
  actionsRunAttempt?: string;
}) {
  const positiveSafeInteger = (text?: string) =>
    text !== undefined &&
    /^[1-9][0-9]*$/u.test(text) &&
    Number.isSafeInteger(Number(text))
      ? Number(text)
      : undefined;
  const id = positiveSafeInteger(actionsRunId);
  const attempt = positiveSafeInteger(actionsRunAttempt);
  return id === undefined || attempt === undefined
    ? {}
    : { actionsRun: { id, attempt } };
}

// Two non-null assertions, links the types cannot express (a guard would be new behaviour):
// `savedExecution!.provider` (`Object.hasOwn(savedExecution ?? {}, ...)` holds only for a defined `savedExecution`), and
// `options.issue!` in a retry refusal (a retry is routed from `--issue`).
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
    ...actionsRunFacts(options),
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
  const controller = new AbortController();
  const abort = (signalName: string) =>
    controller.abort(new Error(`Received ${signalName}`));
  const onInterrupt = () => {
    lifecycle.record("signal-received", { signal: "SIGINT" });
    abort("SIGINT");
  };
  const onTerminate = () => {
    lifecycle.record("signal-received", { signal: "SIGTERM" });
    abort("SIGTERM");
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  const deadline = setTimeout(
    () =>
      controller.abort(
        withStopCode(new Error("Run exceeded its deadline"), "timeout"),
      ),
    options.deadlineMinutes * 60_000,
  );

  let state;
  let runError;
  try {
    state = await runTask(task, phaseRunner, stateDirectory, {
      coordinatorIdentity,
      signal: hostAccess
        ? AbortSignal.any([controller.signal, hostAccess.signal])
        : controller.signal,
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
      hookGate:
        options.runner === "sandcastle"
          ? (range: { base: string; head: string }) =>
              checkCommitHooks({
                repositoryPath: resolveRepositoryPath(options),
                ...range,
              })
          : undefined,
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
      // Recovery of a saved independent run reopens its recorded repository (never the source checkout).
      reopenRunRepository: (metadata: unknown, retainedRef: unknown) =>
        resumePublication
          ? reopenRunRepository(metadata, {
              git: hostGit,
              retainedRef,
              restoreTaskRef: true,
            })
          : reconcileRunRepository(metadata, { git: hostGit }),
      // What a failed phase left in the run repository's task workspace, read from git: the head of the task ref and
      // whether the worktree is dirty. The in-run retry of a transient fault repeats only a phase that left nothing.
      inspectTaskWorkspace: (repository: unknown) => {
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
      },
      intervention: options.intervention,
      ...(writers
        ? {
            report: writers.report,
            publication: writers.publication && {
              ...writers.publication,
              checkTitle: ((request) =>
                checkCommitMessage({
                  repositoryPath: resolveRepositoryPath(options),
                  base: request.startingCommit,
                  message: request.title,
                })) satisfies TitleCheck,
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
        {
          code: error.code,
          taskId: task.id,
          runId: refusedRun,
          issue: options.issue!,
        },
        async () => writers?.tracker,
      );
      throw error;
    }
    // The engine persists a failed state before rethrowing, and links this invocation's run id into it once it has
    // accepted the record. A saved record that does not name this run id belongs to another execution (for example one
    // the engine refused to touch because it already exists): it is never printed as this attempt's result. Without
    // a record for this execution (a lease conflict, a refusal) only the error is printed.
    const saved = await readSavedState(stateDirectory, task.id);
    state = saved?.diagnosticsRunIds?.includes(lifecycle.runId)
      ? saved
      : undefined;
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
          recoverability: retainedPublicationCommit(savedPublication),
          next: "Inspect the coordinator log and saved run on the factory host before submitting another request.",
        });
      throw error;
    }
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    removeUncaughtReporter();
  }
  if (retryEnded && state.retryOf)
    setRequestSummary({ route: "retry", ...savedRetryFacts(state) });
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
  if (state.report?.status === "not-published")
    console.log(`\n--- Run report (not published) ---\n\n${state.report.body}`);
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
