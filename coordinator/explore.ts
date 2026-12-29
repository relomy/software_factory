import { randomUUID } from "node:crypto";
import {
  resolveModelSelection,
  assertModelSelection,
  namesModel,
  selectedModelOptions,
} from "./model-selection.ts";
import { join, resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { acquireLease, releaseLease, WAIT_FOR_PRUNE } from "./lease.ts";
import { ensurePrivateDirectory } from "./private-files.ts";
import { hostGitPassthroughStderr } from "./host-git.ts";
import { resolveCoordinatorRevision } from "./coordinator-revision.ts";

import { createProcessDiagnostics } from "./process-diagnostics.ts";
import { admitActivity } from "./activity.ts";
import { reportUnstartedRun } from "./request-refusal.ts";
import type { ExecutionDeps } from "./execution-inputs.ts";
import { saveRecordAtomically } from "./save-record.ts";
import { createExploreGithub } from "./explore/github.ts";
import {
  parseExploreOptions,
  type ParsedExploreOptions,
} from "./explore/options.ts";
import { publishExploreRun } from "./explore/report-publication.ts";
import { createExplorePersistence } from "./explore/persistence.ts";
import {
  createProgress,
  explorePhaseFacts,
  type ExploreRun,
  type ExploreRunState,
} from "./explore/progress.ts";
import { runExploreInvestigation } from "./explore/investigation.ts";
import { handleExploreFailure } from "./explore/failure.ts";
import { finalizeExplore } from "./explore/finalization.ts";
import { withStopCode } from "./stop-code.ts";
import { claimProcessExit } from "./run-abort.ts";
import { writeRunRecordOutput } from "./actions-summary.ts";
import type { WriteRunRecord } from "./actions-summary.ts";
import { composeRunRecord } from "./run-record.ts";
import { startRunTiming, type RunTiming } from "./run-timing.ts";
import { buildRunSummary } from "./run-summary.ts";

type ModelSelection = ParsedExploreOptions["modelSelection"];

export { createExploreGithub, finalizeExplore, parseExploreOptions };

interface ExploreDependencies {
  createPhaseRunner: ExecutionDeps["createPhaseRunner"];
  hostAccess?: { signal: AbortSignal };
  createExploreGithub: ExploreRun["createGithub"];
  saveRecord?: ExploreRun["saveRecord"];
  canonicalDirectory?: string;
  writeRunRecord?: WriteRunRecord;
  timing?: RunTiming;
  // The two end-of-run operations a signal can land in: the removal of a finished run's output and the lease's release.
  removeRunOutput?: (path: string) => Promise<void>;
  releaseLease?: typeof releaseLease;
  /** The time limit of one activity label synchronization; `SYNC_BUDGET_MS` when absent. */
  activityBudgetMs?: number;
}

// An operator's model flags, settled before the run starts: one that is refused is a usage error and leaves no label,
// as `validateRunOptions` does for an Implement run.
function selectExploreModel(options: ParsedExploreOptions) {
  // With no model flag the issue's footer or the Explore default decides, after the investigation checks the author.
  if (options.runner !== "sandcastle" || namesModel(options)) {
    options.modelSelection = resolveModelSelection(options) as
      | ModelSelection
      | undefined;
    if (options.modelSelection) {
      assertModelSelection(options.modelSelection);
      Object.assign(
        options,
        selectedModelOptions(options, options.modelSelection),
      );
    }
  }
}

// The run's starting commit, id and state directory, all settled before the lease is taken.
function exploreStart(options: ParsedExploreOptions) {
  const head =
    options.startingCommit ??
    hostGitPassthroughStderr(options.repositoryPath, "rev-parse", "HEAD");
  const id = `explore-${randomUUID()}`;
  Object.assign(options, { branch: `factory/${id}`, exploration: true });
  const directory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  ensurePrivateDirectory(directory);
  return { head, id, directory };
}

function reportUnstartedExplore(
  options: ParsedExploreOptions,
  repo: string,
  createGithub: ExploreDependencies["createExploreGithub"],
  canonicalDirectory: string,
  ownLease: boolean,
) {
  return reportUnstartedRun(
    { repo, issue: options.issue },
    () => createGithub({ repo, activityIssue: options.issue }),
    {
      stateDirectory: options.stateDir
        ? resolve(options.stateDir)
        : defaultStateDirectory(),
      canonicalDirectory,
      fixture: options.runner === "fixture",
      ownLease,
    },
  );
}

// The run's start; a failure of it is reported as a run that never started, then rethrown unchanged.
async function startOrReport(
  options: ParsedExploreOptions,
  report: (ownLease: boolean) => Promise<void>,
) {
  selectExploreModel(options);
  try {
    return exploreStart(options);
  } catch (error) {
    await report(false);
    throw error;
  }
}

// Runs an operation until it settles or the signal aborts, whichever is first.
function boundedBy(signal: AbortSignal): ExploreRun["bounded"] {
  return async <T>(operation: () => T | Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        interrupted,
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}

// The interrupt handlers cover the whole lease, from before it is taken to after it is released, and claim the process
// exit from Sandcastle's handler (`run-abort.ts`): a signal in any gap aborts the run, and the run's own cleanup ends it.
function installExploreInterrupt() {
  const controller = new AbortController();
  const onInterrupt = () => controller.abort(new Error("Explore interrupted"));
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  const releaseExit = claimProcessExit();
  const removeInterruptHandlers = () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
    releaseExit();
  };
  return {
    controller,
    removeInterruptHandlers,
    // A signal ends the wait for a lease that `prune` holds, as it does for `update-branch` and the engine; a lease
    // that is not taken leaves no handlers behind.
    async acquire(directory: string, id: string, repo: string) {
      try {
        return await acquireLease(directory, id, repo, {
          ...WAIT_FOR_PRUNE,
          signal: controller.signal,
        });
      } catch (error) {
        removeInterruptHandlers();
        throw error;
      }
    },
  };
}

// A published run still fails on an error after its publication, such as a candidate that was not filed.
function exitCodeOf(state: ExploreRunState) {
  return state.terminationReason === "normal" &&
    state.publication.status === "published" &&
    !state.error
    ? 0
    : 1;
}

// The run's activity-label request. Its transport is built once, on first use.
function exploreActivity(
  options: ParsedExploreOptions,
  repo: string,
  createGithub: ExploreDependencies["createExploreGithub"],
  {
    canonicalDirectory,
    budgetMs,
  }: { canonicalDirectory: string; budgetMs: number | undefined },
) {
  let github: Awaited<ReturnType<typeof createGithub>> | undefined;
  return {
    // Explore's saved repository and issue are its explicit source association.
    source: { repo, issue: options.issue },
    clearAttention: true,
    ...(options.runner === "fixture" ? { skipReason: "fixture" } : {}),
    createTracker: async () =>
      (github ??= await createGithub({
        repo,
        activityIssue: options.issue,
      })),
    canonicalDirectory,
    warn: (message: string) => console.error(message),
    ...(budgetMs === undefined ? {} : { budgetMs }),
  };
}

export async function runExploreCommand(
  args: string[],
  {
    createPhaseRunner,
    hostAccess,
    createExploreGithub: createGithub,
    // The persistence for the accepted record, label diagnostics and the final-end save: one atomic file replace.
    saveRecord = saveRecordAtomically,
    canonicalDirectory = defaultStateDirectory(),
    writeRunRecord = writeRunRecordOutput,
    timing = startRunTiming(),
    removeRunOutput,
    releaseLease: release = releaseLease,
    activityBudgetMs,
  }: ExploreDependencies,
) {
  const { publishing, options, repo } = parseExploreOptions(args);
  if (publishing) return publishExploreRun(options, repo, createGithub);
  // A run that fails before its investigation starts has no accepted record to end a label from: its request is
  // consumed and nothing retries it, so it leaves `agent:needs-attention`. A request that finds the lease held changes
  // no label: it belongs to the run that holds it.
  const reportUnstarted = (ownLease: boolean) =>
    reportUnstartedExplore(
      options,
      repo,
      createGithub,
      canonicalDirectory,
      ownLease,
    );
  const { head, id, directory } = await startOrReport(options, reportUnstarted);
  const { controller, removeInterruptHandlers, acquire } =
    installExploreInterrupt();
  const lease = await acquire(directory, id, repo);
  // Set once the managed admission has passed (a refusal of it chose no label) and until the investigation starts.
  let settingUp = false;
  let lifecycle;
  let state!: ExploreRunState;
  const revision = resolveCoordinatorRevision();
  const progress = createProgress();
  // The whole acquired region releases the lease, including fallible diagnostics, directory and state setup.
  try {
    controller.signal.throwIfAborted();
    const statePath = join(directory, `${id}.json`);
    // Issue activity is decided under the lease, before anything is saved: an unsafe managed admission is refused.
    const activity = await admitActivity({
      activity: exploreActivity(options, repo, createGithub, {
        canonicalDirectory,
        budgetMs: activityBudgetMs,
      }),
      stateDirectory: directory,
      taskId: id,
      statePath,
      persist: (path, record) =>
        saveRecord(path, `${JSON.stringify(record, null, 2)}\n`),
    });
    settingUp = true;
    // A signal during admission: the run ends here, and `reportUnstarted` releases what admission took.
    controller.signal.throwIfAborted();
    lifecycle = createProcessDiagnostics({
      diagnosticsDirectory: join(directory, "diagnostics", id),
      taskId: id,
      runId: id,
    });
    lifecycle.record("run-started", {
      kind: "explore",
      startingCommit: head,
      ...revision,
    });
    state = {
      taskId: id,
      runId: id,
      kind: "explore",
      repo,
      issue: options.issue,
      startingCommit: head,
      timing: { ...timing },
      executionConfig: { ...options, claudeTokenFile: undefined },
      investigationOutcome: null,
      terminationReason: null,
      publication: { status: "not-published" },
      history: [],
      linkedContext: {
        scope:
          "Only explicit first-hop references in the complete originating discussion are selected, in appearance order: at most 20 candidates, 5 read attempts, 8 KiB per reference and 24 KiB total. Links inside references are not followed. Unsupported, inaccessible and over-budget references may contain material evidence; conclusions remain limited by these omissions.",
        references: [],
        additionalOmissions: 0,
      },
    };
    const {
      save,
      draftDirectory,
      evidenceDirectory,
      retainExperiments,
      renderReport,
      renderDeadlineReport,
    } = createExplorePersistence({ state, options, directory, id, head });
    const signal = hostAccess
      ? AbortSignal.any([controller.signal, hostAccess.signal])
      : controller.signal;
    let deadlineExpired = false;
    const deadline = setTimeout(() => {
      deadlineExpired = true;
      controller.abort(
        withStopCode(
          new Error("Explore exceeded its overall deadline"),
          "timeout",
        ),
      );
    }, options.deadlineMinutes * 60_000);
    const bounded = boundedBy(signal);
    // From here the run's own lifecycle ends its label (`finalizeExplore`).
    settingUp = false;
    try {
      await runExploreInvestigation({
        state,
        options,
        progress,
        directory,
        id,
        head,
        repo,
        signal,
        bounded,
        save,
        createGithub,
        // Explore hands the runner its own narrower options, not the full `CliOptions` that `main` types it with.
        createPhaseRunner: createPhaseRunner as ExploreRun["createPhaseRunner"],
        activity,
        draftDirectory,
        evidenceDirectory,
        retainExperiments,
        renderReport,
      });
    } catch (error) {
      await handleExploreFailure(
        {
          state,
          options,
          progress,
          repo,
          signal,
          lease,
          save,
          createGithub,
          draftDirectory,
          retainExperiments,
          renderReport,
          renderDeadlineReport,
        },
        error,
        deadlineExpired,
      );
    } finally {
      await finalizeExplore({
        state,
        progress,
        lease,
        statePath,
        activity,
        saveRecord,
        evidenceDirectory,
        deadline,
        directory,
        id,
        removeRunOutput,
      });
    }
  } catch (error) {
    if (settingUp) await reportUnstarted(true);
    throw error;
  } finally {
    await release(lease, id).finally(removeInterruptHandlers);
  }
  const exitCode = exitCodeOf(state);
  lifecycle.record("run-ended", {
    exitCode,
    investigationOutcome: state.investigationOutcome,
    terminationReason: state.terminationReason,
    publicationStatus: state.publication.status,
  });
  await lifecycle.recordSummary(() => {
    return buildRunSummary({
      runId: id,
      revision,
      target: { repo, number: options.issue },
      operation: "explore",
      outcome: {
        investigationOutcome: state.investigationOutcome,
        terminationReason: state.terminationReason,
        publicationStatus: state.publication.status,
      },
      phases: explorePhaseFacts(progress),
      diagnosticsDirectory: join(directory, "diagnostics", id),
    });
  });
  const runRecord = composeRunRecord(state);
  await writeRunRecord(runRecord);
  console.log(
    JSON.stringify(
      {
        ...state,
        statePath: join(directory, `${id}.json`),
        exitCode,
        runRecord,
      },
      null,
      2,
    ),
  );
  return exitCode;
}
