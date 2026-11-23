// Run execution: supervises an admitted run (diagnostics, phase runner, signals, deadline), hands it to the engine, and reports its outcome. Hides how a failed run's saved state is recovered and how the outcome becomes an exit code.
import { resolve } from "node:path";
import { writePublicationSummary } from "./actions-summary.mjs";
import { describeEndedRun, exitCodeForStatus } from "./cli-output.mjs";
import { runTask } from "./engine.mjs";
import { errorExcerpt, errorMessageText } from "./error-output.mjs";
import {
  readSavedState,
  type ExecutionDeps,
  type RunInputs,
  type RunRepositoryStart,
} from "./execution-inputs.ts";
import { checkCommitHooks } from "./hook-gate.mjs";
import { hostGit } from "./host-git.mjs";
import { createLangfuseObserver } from "./observation.mjs";
import {
  createProcessDiagnostics,
  installProcessReporters,
} from "./process-diagnostics.mjs";
import {
  publicationSummary,
  retainedPublicationCommit,
} from "./publication-summary.ts";
import { RetryRefusal } from "./retry.mjs";
import { savedRetryFacts } from "./retry-text.mjs";
import type { RunAdmission } from "./run-admission.ts";
import {
  initializeRunRepository,
  reconcileRunRepository,
  reopenRunRepository,
} from "./run-repository.mjs";
import { runStorageDirectory } from "./run-storage-directory.mjs";
import { issueActivity } from "./source-association-request.ts";
// Two non-null assertions, each a link the types cannot express (a guard would be new behaviour): `startFromMain`'s
// `options.repositoryPath!` (`startingCommit` implies `--implement-from-main`, which requires `--repo`) and
// `savedExecution!.provider` (`Object.hasOwn(savedExecution ?? {}, ...)` holds only for a defined `savedExecution`).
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
  { options, commands, savedExecution, writers, reviewPullRequest }: RunInputs,
  {
    createPhaseRunner,
    createActivityTracker,
    coordinatorIdentity,
    reportProcessLifecycle,
    hostAccess,
    summarizeInActions,
    setRequestSummary,
  }: ExecutionDeps
): Promise<number> {
  const lifecycle = createProcessDiagnostics({
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
    taskId: task.id,
  });
  lifecycle.record("run-started", {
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
      }
    );
  } catch (error) {
    lifecycle.record("cli-error", {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const removeUncaughtReporter = reportProcessLifecycle
    ? installProcessReporters((event: string, details: object | undefined) =>
        lifecycle.record(event, details)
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
    () => controller.abort(new Error("Run exceeded its deadline")),
    options.deadlineMinutes * 60_000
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
        ? { repositoryPath: resolve(options.repositoryPath!) }
        : undefined,
      reviewPullRequest,
      // The model's commits live in the run's repository: the engine's range names the independent one, otherwise
      // the source repository (a legacy run's Sandcastle worktrees share its object store).
      hookGate:
        options.runner === "sandcastle"
          ? (range: { base: string; head: string }) =>
              checkCommitHooks({
                repositoryPath: resolve(options.repositoryPath),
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
                sourcePath: resolve(options.repositoryPath),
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
      intervention: options.intervention,
      ...(writers
        ? {
            report: writers.report,
            publication: writers.publication,
            discussionReader: writers.discussionReader,
            writerIdentity: writers.identity,
          }
        : {}),
      // --no-writers: nothing is published; the report is kept in state and printed, identity recorded as none.
      ...(options.implementFromMain && options.noWriters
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
        unattended: Boolean(hostAccess),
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
        message: error instanceof Error ? error.message : String(error),
      });
      if (summarizeInActions)
        await writePublicationSummary({
          taskId: task.id,
          state: savedPublication,
          stoppedAt: "run admission",
          recoverability: retainedPublicationCommit(savedPublication),
          next: "Inspect the coordinator log and saved run on the factory host before submitting another request.",
          unattended: Boolean(hostAccess),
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
      2
    )
  );
  if (state.report?.status === "not-published")
    console.log(`\n--- Run report (not published) ---\n\n${state.report.body}`);
  if (runError) {
    console.error(
      runError instanceof Error ? runError.message : String(runError)
    );
  }
  if (summarizeInActions)
    await writePublicationSummary({
      taskId: task.id,
      state,
      ...publicationSummary(state),
      unattended: Boolean(hostAccess),
    });
  const exitCode = runError
    ? exitCodeForStatus(state.status) || 1
    : exitCodeForStatus(state.status) ||
      (state.publicationNeedsAttention ? 1 : 0);
  lifecycle.record("run-ended", {
    exitCode,
    status: state.status,
    phase: state.currentPhase ?? null,
  });
  return exitCode;
}
