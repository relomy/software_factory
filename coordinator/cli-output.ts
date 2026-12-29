// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { savedActivityTarget } from "./activity.ts";
import { savedCommitCommands, unreadableReviewNote } from "./ended-run-text.ts";
import type { RecordedCheckAttempt } from "./phase-execution-types.ts";
import { describeCheckTimeout } from "./check-timeout.ts";
import { describeSandboxHooks } from "./sandbox-hooks.ts";
import { taskWorktreeRoot } from "./run-repository.ts";
import { describeSandcastleIgnore } from "./sandcastle-ignore.ts";
import { blockerOf } from "./reason-kind.ts";
import type { AutomaticRetry } from "./transient-fault.ts";
import type { EndDetails } from "./run-outcome.ts";
import { endedOnInvalidResult, readRunOutcome } from "./run-outcome-read.ts";
import { composeRunRecord } from "./run-record.ts";
import { shellQuote } from "./shell-quote.ts";

// A saved evidence item names a file; an item that does not is left out of the summary's evidence list.
const hasPath = (item: unknown): item is { path: string } =>
  typeof item === "object" &&
  item !== null &&
  "path" in item &&
  typeof item.path === "string";

interface HistoryEntry {
  phase?: string;
  status?: string;
  attempt?: number;
  evidence?: unknown[];
  continuation?: {
    kind?: string;
    reason?: string;
    evidence: Array<string | null>;
  };
  invalidResult?: { error?: string };
  modelWork?: { head?: string };
  modelObservations?: unknown[];
}

/** The fields of an ended run's saved record that the summary reads. `status` is the saved field: an end status, or a
 * `running` or `published` record, or a legacy `triage` or `readiness-complete`. */
export interface EndedRecord {
  taskId?: string;
  status: string;
  reasonKind?: EndDetails["reasonKind"];
  reason?: string;
  error?: string;
  failedPhase?: string;
  automaticRetries?: AutomaticRetry[];
  questions?: string[];
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
  unreadableReview?: { error?: string; comment?: unknown };
  history?: HistoryEntry[];
  checkAttempts?: RecordedCheckAttempt[];
  sandboxHooks?: { outcome: string };
  sandcastleIgnore?: { outcome?: string };
  writerIdentity?: unknown;
  executionConfig?: { modelSelection?: unknown; runner?: unknown };
  activity?: {
    label?: string;
    policy?: string;
    skipReason?: string;
    attempt?: unknown;
    sync?: unknown;
    attentionSync?: unknown;
    pullRequestSync?: unknown;
    pullRequestAttentionSync?: unknown;
  };
  sourceAssociation?: unknown;
  activityTarget?: unknown;
  publication?: { commit?: string; pullRequest?: unknown };
  /** The run's independent repository, which holds its task branch and worktree; absent from a legacy record. */
  runRepository?: { repositoryPath?: string; taskWorkspace?: string };
  correctionCycles?: unknown;
  currentHead?: string;
  reviewedHeads?: unknown;
}

/** The CLI options that name a Sandcastle run's repository and task branch. */
export interface EndedRunOptions {
  runner?: string;
  repositoryPath?: string | null;
  branch?: string | null;
}

// `runId` identifies the execution that just ended (the id its diagnostics record and its state links), as opposed to
// `taskId`, which names the task across every execution. It is omitted when the caller has no execution to name.
export function describeEndedRun({
  state,
  stateDirectory,
  options = {},
  runId,
}: {
  state: EndedRecord;
  stateDirectory: string;
  options?: EndedRunOptions;
  runId?: string;
}) {
  // An `invalid-result` end may run checks after the phase, so the phase that ended the run is not the last entry.
  // An unreadable review that left no commit ends `human-review` and has the same entry.
  const outcome = readRunOutcome(state);
  const ended =
    endedOnInvalidResult(outcome) ||
    (outcome.status === "human-review" && outcome.unreadableReview)
      ? (state.history ?? [])
          .filter((entry) => entry.status === "invalid-result")
          .at(-1)
      : undefined;
  const last = ended ?? state.history?.at(-1);
  const evidence = (last?.evidence ?? []).flatMap((item) =>
    hasPath(item) ? [resolve(stateDirectory, item.path)] : [],
  );
  const sandboxHooks = state.sandboxHooks ?? { outcome: "not-run" };
  const sandcastleIgnore = state.sandcastleIgnore ?? { outcome: "not-run" };
  const target = sandcastleBranchTarget(state, options);
  const cleanup = target
    ? sandcastleWorktree(
        target.runRepositoryPath,
        target.branch,
        target.taskWorkspace,
      )
    : undefined;
  return {
    taskId: state.taskId,
    ...(runId === undefined ? {} : { runId }),
    status: state.status,
    phase: state.failedPhase ?? last?.phase ?? null,
    error:
      state.error ??
      (ended ? (state.reason ?? ended.invalidResult?.error) : null) ??
      null,
    note: unreadableReviewNote(state),
    checkTimeout: describeCheckTimeout(state),
    // Each automatic retry of a transient fault inside the run (ADR 0009), empty for a run that had none.
    automaticRetries: (state.automaticRetries ?? []).map(
      ({ phase, attempt, cause }) => ({ phase, attempt, cause }),
    ),
    questions: state.questions ?? [],
    blocker: blockerOf(state) ?? null,
    evidence,
    continuations: (state.history ?? [])
      .filter((entry) => entry.continuation)
      .map(({ phase, attempt, continuation }) => ({
        phase,
        attempt,
        kind: continuation!.kind,
        reason: continuation!.reason,
        evidence: continuation!.evidence.map((path) =>
          path ? resolve(stateDirectory, path) : null,
        ),
      })),
    worktreePath: cleanup?.retained ? cleanup.path : null,
    // Listed before the cleanup: the cleanup deletes the task branch, which may hold the only copy of this commit.
    preserveCommand: target
      ? (savedCommitCommands(state, target)?.preserve ?? null)
      : null,
    cleanupCommand: cleanup?.cleanupCommand ?? null,
    writerIdentity: state.writerIdentity ?? null,
    modelSelection: state.executionConfig?.modelSelection ?? null,
    modelObservations: (state.history ?? []).flatMap(
      (entry) => entry.modelObservations ?? [],
    ),
    activity: describeActivity(state),
    // A run whose sandbox never opened recorded nothing; say so rather than leave a silent null.
    sandboxHooks: {
      ...sandboxHooks,
      summary: describeSandboxHooks(sandboxHooks),
    },
    sandcastleIgnore: {
      ...sandcastleIgnore,
      summary: describeSandcastleIgnore(sandcastleIgnore),
    },
    correctionCycles: state.correctionCycles,
    currentHead: state.currentHead,
    reviewedHeads: state.reviewedHeads,
    stateFile: resolve(stateDirectory, `${state.taskId}.json`),
    runRecord: composeRunRecord(state, runId === undefined ? {} : { runId }),
  };
}

// The issue-activity label outcome: whether it applied, why it was skipped, and the latest bounded transport
// diagnostic. The diagnostic is not a lifecycle state, and absence of the label proves nothing about other runs.
function describeActivity(state: EndedRecord) {
  if (!state.activity) return null;
  const {
    label,
    policy,
    skipReason,
    attempt,
    sync,
    attentionSync,
    pullRequestSync,
    pullRequestAttentionSync,
  } = state.activity;
  return {
    label,
    policy,
    ...(skipReason ? { skipReason } : {}),
    source: state.sourceAssociation ?? null,
    target: savedActivityTarget(state) ?? null,
    attempt,
    sync: sync ?? null,
    ...(attentionSync ? { attentionSync } : {}),
    // The labels written to the pull request an Implement run published, apart from its source issue's.
    ...(pullRequestSync ? { pullRequestSync } : {}),
    ...(pullRequestAttentionSync ? { pullRequestAttentionSync } : {}),
  };
}

// The Sandcastle branch commands (preserve and cleanup) apply only to a Sandcastle run that names its source checkout,
// its task branch and its run repository, where the task branch and worktree live. A record with no run repository
// (a legacy one) gets no commands: they would name the source checkout, which holds none of the run's work.
function sandcastleBranchTarget(state: EndedRecord, options: EndedRunOptions) {
  if (options.runner !== "sandcastle") return null;
  const runRepository = state.runRepository;
  if (
    !options.repositoryPath ||
    !options.branch ||
    !runRepository?.repositoryPath
  )
    return null;
  return {
    sourcePath: resolve(options.repositoryPath),
    runRepositoryPath: runRepository.repositoryPath,
    taskWorkspace: runRepository.taskWorkspace,
    branch: options.branch,
  };
}

// Sandcastle's managed worktree for a named branch lives at <repo>/.sandcastle/worktrees/<branch with / as ->, or at
// the `taskWorkspace` the run recorded when it opened one. Sandcastle removes it on close unless it has uncommitted
// changes, so the removal step is only for a worktree that is on disk now (`retained`); the branch outlives the
// worktree and is always deleted.
export function sandcastleWorktree(
  repositoryPath: string,
  branch: string,
  taskWorkspace?: string,
) {
  const path =
    taskWorkspace ??
    join(taskWorktreeRoot(repositoryPath), branch.replaceAll("/", "-"));
  const retained = existsSync(path);
  // Independent steps joined by ";" (never "&&") so one step's failure cannot block the next.
  // Removal and branch deletion fail when the worktree or branch is already gone, so they tolerate it with "|| true".
  // The prune stays: it drops the registration of a worktree whose directory is gone, which blocks branch deletion.
  const repo = shellQuote(repositoryPath);
  const cleanupCommand = [
    ...(retained
      ? [`git -C ${repo} worktree remove --force ${shellQuote(path)} || true`]
      : []),
    `git -C ${repo} worktree prune`,
    `git -C ${repo} branch -D ${shellQuote(branch)} || true`,
  ].join("; ");
  return { path, retained, cleanupCommand };
}
