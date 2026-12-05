// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  quote,
  savedCommitCommands,
  unreadableReviewNote,
} from "./ended-run-text.mjs";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { describeSandcastleIgnore } from "./sandcastle-ignore.mjs";
import { blockerOf } from "./reason-kind.ts";
import type { ReasonKind } from "./reason-kind.ts";

interface HistoryEntry {
  phase?: string;
  status?: string;
  attempt?: number;
  evidence?: Array<{ path: string }>;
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
  reasonKind?: ReasonKind;
  reason?: string;
  error?: string;
  failedPhase?: string;
  questions?: string[];
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
  unreadableReview?: { error?: string; comment?: unknown };
  history?: HistoryEntry[];
  sandboxHooks?: { outcome?: string };
  sandcastleIgnore?: { outcome?: string };
  writerIdentity?: unknown;
  executionConfig?: { modelSelection?: unknown };
  activity?: {
    label?: string;
    policy?: string;
    skipReason?: string;
    attempt?: unknown;
    sync?: unknown;
    attentionSync?: unknown;
  };
  sourceAssociation?: unknown;
  publication?: { commit?: string; pullRequest?: unknown };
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

// Process exit code per end status; documented in coordinator/README.md. Statuses not listed completed what was asked and exit 0.
const NON_SUCCESS_EXIT_CODES: Readonly<Record<string, number>> = {
  failed: 1,
  "checks-failed": 2,
  "needs-human": 3,
};

export function exitCodeForStatus(status: string) {
  return NON_SUCCESS_EXIT_CODES[status] ?? 0;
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
  const ended =
    state.reasonKind === "invalid-result" || state.unreadableReview
      ? (state.history ?? [])
          .filter((entry) => entry.status === "invalid-result")
          .at(-1)
      : undefined;
  const last = ended ?? state.history?.at(-1);
  const evidence = (last?.evidence ?? []).map((item) =>
    resolve(stateDirectory, item.path)
  );
  const sandboxHooks = state.sandboxHooks ?? { outcome: "not-run" };
  const sandcastleIgnore = state.sandcastleIgnore ?? { outcome: "not-run" };
  const target = sandcastleBranchTarget(options);
  const cleanup = target
    ? sandcastleWorktree(target.repositoryPath, target.branch)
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
          path ? resolve(stateDirectory, path) : null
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
      (entry) => entry.modelObservations ?? []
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
  };
}

// The issue-activity label outcome: whether it applied, why it was skipped, and the latest bounded transport
// diagnostic. The diagnostic is not a lifecycle state, and absence of the label proves nothing about other runs.
function describeActivity(state: EndedRecord) {
  if (!state.activity) return null;
  const { label, policy, skipReason, attempt, sync, attentionSync } =
    state.activity;
  return {
    label,
    policy,
    ...(skipReason ? { skipReason } : {}),
    source: state.sourceAssociation ?? null,
    attempt,
    sync: sync ?? null,
    ...(attentionSync ? { attentionSync } : {}),
  };
}

// The Sandcastle branch commands (preserve and cleanup) apply only to a Sandcastle run that names its repository and
// task branch.
function sandcastleBranchTarget(options: EndedRunOptions) {
  if (options.runner !== "sandcastle") return null;
  if (!options.repositoryPath || !options.branch) return null;
  return {
    repositoryPath: resolve(options.repositoryPath),
    branch: options.branch,
  };
}

// Sandcastle's managed worktree for a named branch lives at <repo>/.sandcastle/worktrees/<branch with / as ->.
// Sandcastle removes it on close unless it has uncommitted changes, so the removal step is only for a worktree that
// is on disk now (`retained`); the branch outlives the worktree and is always deleted.
export function sandcastleWorktree(repositoryPath: string, branch: string) {
  const path = join(
    repositoryPath,
    ".sandcastle",
    "worktrees",
    branch.replaceAll("/", "-")
  );
  const retained = existsSync(path);
  // Independent steps joined by ";" (never "&&") so one step's failure cannot block the next.
  // Removal and branch deletion fail when the worktree or branch is already gone, so they tolerate it with "|| true".
  // The prune stays: it drops the registration of a worktree whose directory is gone, which blocks branch deletion.
  const repo = quote(repositoryPath);
  const cleanupCommand = [
    ...(retained
      ? [`git -C ${repo} worktree remove --force ${quote(path)} || true`]
      : []),
    `git -C ${repo} worktree prune`,
    `git -C ${repo} branch -D ${quote(branch)} || true`,
  ].join("; ");
  return { path, retained, cleanupCommand };
}
