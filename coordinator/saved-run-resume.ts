// Resumes a saved run at checks or publication recovery, or starts a fresh saved run, once the retry archive (if any) is in place.
// `runTask` calls it under its lease.
import { readFile } from "node:fs/promises";
import {
  assertSavedActivityTarget,
  assertSourceAssociation,
  isSourceAssociation,
  type ActivityTarget,
} from "./activity.ts";
import { sameIdentity, taskContentIdentity } from "./coordinator-identity.ts";
import { archiveRetryCandidate } from "./retry-archive.ts";
import { RetryRefusal } from "./retry.ts";
import { persist } from "./run-persistence.ts";
import { linkDiagnostics, reportRecoveries } from "./run-outcome.ts";
import { requireHead } from "./task-validation.ts";
import { parseSavedRun } from "./saved-run-validation.ts";
import type { SavedRun } from "./saved-run-validation.ts";
import {
  classifyRecovery,
  isReportOnlyRecovery,
  operatorAbandonment,
  publicationIntent,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import { isMissing } from "./missing-file.ts";

type SourceIssueArgument = Parameters<
  typeof assertSourceAssociation
>[0]["saved"];

// The saved run is checked where it is loaded below (`parseSavedRun`); every module that reads the record imports its type
// from here.
export type { SavedRun };

export interface ResumeRequest {
  task: { id: string; input: { head?: string } };
  statePath: string;
  stateDirectory: string;
  resumeChecks: boolean;
  coordinatorIdentity: unknown;
  executionConfig: unknown;
  intervention: unknown;
  reopenRunRepository:
    | ((
        runRepository: unknown,
        retainedRef?: unknown,
      ) => { currentHead: string })
    | undefined;
  suppliedSource: unknown;
  /** The checkout the request resolved its repository from; a retry recovers a missing association against it. */
  suppliedCheckout?: string;
  suppliedTarget?: ActivityTarget;
  resumePublication: boolean;
  retryEnded: boolean;
  diagnosticsRunId: string | undefined;
}

export async function resumeOrStartRun({
  task,
  statePath,
  stateDirectory,
  resumeChecks,
  coordinatorIdentity,
  executionConfig,
  intervention,
  reopenRunRepository,
  suppliedSource,
  suppliedCheckout,
  suppliedTarget,
  resumePublication,
  retryEnded,
  diagnosticsRunId,
}: ResumeRequest) {
  const hasSavedState = await exists(statePath);
  const retryMetadata =
    hasSavedState && retryEnded
      ? await archiveRetryCandidate({
          statePath,
          stateDirectory,
          taskId: task.id,
          suppliedSource,
          suppliedCheckout,
          suppliedTarget,
          diagnosticsRunId,
          task,
        })
      : undefined;
  if (hasSavedState && !retryEnded) {
    if (!resumeChecks && !resumePublication)
      throw new Error(
        `Task ${task.id} already has a state record; use an explicit supported resume operation`,
      );
    const state = parseSavedRun(JSON.parse(await readFile(statePath, "utf8")), {
      taskId: task.id,
      origin: "loaded",
    });
    if (state.cleanupError)
      throw new Error(
        "Previous execution termination is unconfirmed; retain its work and evidence and start a new run only after verifying the execution and all children stopped",
      );
    // Nothing below changes the saved run until its recorded repository has been reopened and agrees with the
    // run's own record; a refusal names the storage and leaves it, its work and the state record untouched.
    const retained = state.runRepository
      ? `run repository at ${state.runRepository.repositoryPath} (${state.runRepository.status}) and its work are retained untouched`
      : undefined;
    // An abandoned attempt is refused here, before recovery reopens or changes anything.
    const abandonment = operatorAbandonment(state);
    if (abandonment)
      throw new Error(
        `Task ${task.id} was abandoned by the operator at ${abandonment.at}; its execution cannot be resumed; reapply \`agent:implement\` to retry under the same task identity, with new issue input if its ended outcome requires it${retained ? `; the ${retained}` : ""}`,
      );
    // A changed source issue is refused here, before recovery reopens or changes anything. It is
    // separate from the exact execution-configuration comparison and never part of the run's identity.
    // `state` and `suppliedSource` are unvalidated JSON; only the two issue fields are cast.
    assertSourceAssociation({
      saved: state.sourceAssociation as SourceIssueArgument,
      supplied: suppliedSource as SourceIssueArgument,
      taskId: task.id,
      retained,
    });
    assertSavedActivityTarget(state, suppliedTarget, task.id, retained);
    const identityMatches = sameIdentity(
      state.inputIdentity,
      taskContentIdentity(task),
    );
    if (resumePublication) {
      const problem = publicationRecoveryProblem(state);
      if (
        problem ||
        !suppliedSource ||
        !state.sourceAssociation ||
        state.taskId !== task.id ||
        !identityMatches ||
        !sameIdentity(
          resumeExecutionConfig(state.executionConfig),
          executionConfig,
        )
      )
        throw new Error(
          problem ??
            "Saved publication does not match this issue, task or execution configuration; inspect the saved run",
        );
      const intent = publicationIntent(state)!;
      const reportOnly = isReportOnlyRecovery(state);
      const reopened = reopenRunRepository?.(
        state.runRepository,
        intent.commit === state.currentHead ? intent.retainedRef : undefined,
      );
      if (reopened?.currentHead !== state.currentHead)
        throw new Error(
          "The retained run repository does not match the exact publication commit; inspect the saved run and restore its retained storage",
        );
      state.events.push({
        type: "resume",
        operation: "publication",
        reportOnly,
        commit: state.currentHead,
        priorOutcome: {
          status: state.status,
          phase: state.failedPhase ?? state.failedStage ?? state.currentPhase,
          ...earlierCause(state),
          findings: state.findings,
          finishedAt: state.finishedAt,
          writerIdentity: state.writerIdentity,
        },
        at: new Date().toISOString(),
      });
      state.status = "running";
      state.currentPhase = "checks";
      clearEarlierEnd(state);
      delete state.failedPhase;
      delete state.failedStage;
      delete state.publicationNeedsAttention;
      await persist(statePath, state);
      return state;
    }
    const lastHistory = state.history.at(-1);
    if (state.executionConfig?.readinessOnly === true)
      throw new Error(
        "Saved readiness-only runs cannot be resumed; start a new run or abandon the saved execution",
      );
    const lastFailedChecks =
      lastHistory?.phase === "checks" &&
      lastHistory.status === "completed" &&
      lastHistory.result?.result === "failed";
    // An independent run's repository outlives the process, so a run that stopped mid-run (left `running` by a
    // crash, or `failed` in a later phase) can resume at checks once its implementation result is on record.
    // Anything earlier would need the model again, and unexpected source-git changes are never resumed over.
    const { interrupted, unrecoverable } = classifyRecovery(state);
    if (
      state.taskId !== task.id ||
      !identityMatches ||
      !sameIdentity(state.coordinatorIdentity, coordinatorIdentity) ||
      !sameIdentity(
        resumeExecutionConfig(state.executionConfig),
        executionConfig,
      ) ||
      !(interrupted || (state.status === "checks-failed" && lastFailedChecks))
    ) {
      throw new Error(
        `--resume-checks requires the matching task identity and a saved checks-failed state${retained ? `, or an interrupted run whose implementation result is recorded${unrecoverable ? ` (not recoverable: ${unrecoverable})` : ""}; the ${retained}` : ""}`,
      );
    }
    requireHead(state.currentHead, "saved current head");
    if (state.runRepository) {
      if (!reopenRunRepository)
        throw new Error(
          `Cannot recover: no run repository reopen capability was supplied and the source checkout is never a fallback; the ${retained}`,
        );
      if (state.runRepository.currentHead !== state.currentHead)
        throw new Error(
          `Saved run repository at ${state.runRepository.repositoryPath} records head ${state.runRepository.currentHead} but the run's head is ${state.currentHead}; the repository and its work are retained untouched`,
        );
      const reopened = reopenRunRepository(state.runRepository);
      if (reopened.currentHead !== state.currentHead) {
        // The model's commit was made but the state was not saved before the interruption.
        if (!interrupted)
          throw new Error(
            `Saved run repository at ${state.runRepository.repositoryPath} is at ${reopened.currentHead} but the run's head is ${state.currentHead}; the repository and its work are retained untouched`,
          );
        state.events.push({
          type: "head-reconciled",
          from: state.currentHead,
          to: reopened.currentHead,
          at: new Date().toISOString(),
        });
        state.currentHead = reopened.currentHead;
        state.runRepository.currentHead = reopened.currentHead;
      }
      if (interrupted) {
        state.events.push({
          type: "interrupted-run-recovered",
          priorStatus: state.status,
          priorPhase: state.failedPhase ?? state.currentPhase,
          at: new Date().toISOString(),
        });
        delete state.failedPhase;
      }
    }
    state.status = "running";
    state.currentPhase = "checks";
    recordChecksResume(state, intervention);
    reportRecoveries.add(state);
    clearBeforeNewReview(state);
    await persist(statePath, state);
    return state;
  }
  if (resumePublication)
    throw new Error(
      "No saved implementation publication exists; inspect the issue's task record",
    );
  if (resumeChecks)
    throw new Error(`No saved checks-failed state exists for task ${task.id}`);
  if (retryEnded && !hasSavedState)
    throw new RetryRefusal({
      refusal: "unavailable-record",
      message: `No saved ended run exists to retry for task ${task.id}`,
    });

  const state = parseSavedRun(
    {
      taskId: task.id,
      status: "running",
      currentPhase: "accepted",
      inputIdentity: taskContentIdentity(task),
      coordinatorIdentity,
      executionConfig,
      currentHead: task.input.head,
      startingCommit: task.input.head,
      correctionCycles: 0,
      reviewedHeads: [],
      checkAttempts: [],
      events: [
        { type: "task-started", at: new Date().toISOString() },
        ...(retryMetadata ? [retryMetadata.event] : []),
        ...(typeof intervention === "string" && intervention.length > 0
          ? [
              {
                type: "operator-intervention",
                note: intervention,
                at: new Date().toISOString(),
              },
            ]
          : []),
      ],
      history: [],
      // Saved before setup can fail, so a retry of an early setup failure still names its issue. A Review's target is
      // its pull request, saved at the first turn; an association saved earlier would read as an issue target.
      ...(retryMetadata?.sourceAssociation
        ? { sourceAssociation: retryMetadata.sourceAssociation }
        : isSourceAssociation(suppliedSource) &&
            suppliedTarget?.kind === "issue"
          ? { sourceAssociation: { ...suppliedSource } }
          : {}),
      ...(retryMetadata
        ? { retryOf: retryMetadata.retryOf, runNumber: retryMetadata.runNumber }
        : {}),
      startedAt: new Date().toISOString(),
    },
    { taskId: task.id, origin: "new" },
  );
  if (retryMetadata) linkDiagnostics(state, diagnosticsRunId);
  await persist(statePath, state);
  return state;
}

function recordChecksResume(state: SavedRun, intervention: unknown) {
  state.events.push({
    type: "resume",
    operation: "checks",
    intervention:
      typeof intervention === "string" && intervention.length > 0
        ? intervention
        : null,
    priorOutcome: earlierCause(state),
    at: new Date().toISOString(),
  });
}

// Why the earlier end happened, kept in the resume event because the record's own fields are cleared.
function earlierCause({
  error,
  reason,
  reasonPhase,
  reasonKind,
  stopCode,
}: SavedRun) {
  return { error, reason, reasonPhase, reasonKind, stopCode };
}

// A resumed run is running again: what its earlier end recorded must not be read as part of the next one.
function clearEarlierEnd(state: SavedRun) {
  delete state.finishedAt;
  delete state.findings;
  delete state.error;
  delete state.reason;
  delete state.reasonPhase;
  delete state.reasonKind;
  delete state.stopCode;
}

// A checks resume reviews again, so the earlier unreadable review goes too. A publication resume keeps it: a
// report-only recovery still reports it.
function clearBeforeNewReview(state: SavedRun) {
  clearEarlierEnd(state);
  delete state.unreadableReview;
}

function resumeExecutionConfig(saved: { readinessOnly?: boolean } | undefined) {
  if (saved?.readinessOnly !== false) return saved;
  const { readinessOnly: _readinessOnly, ...configuration } = saved;
  return configuration;
}

async function exists(path: string) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
