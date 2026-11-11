// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { describeSandcastleIgnore } from "./sandcastle-ignore.mjs";

// Process exit code per end status; documented in coordinator/README.md. Statuses not listed completed what was asked and exit 0.
const NON_SUCCESS_EXIT_CODES = {
  failed: 1,
  "checks-failed": 2,
  "needs-human": 3,
};

export function exitCodeForStatus(status) {
  return NON_SUCCESS_EXIT_CODES[status] ?? 0;
}

export function describeEndedRun({ state, stateDirectory, options = {} }) {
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
    status: state.status,
    phase: state.failedPhase ?? last?.phase ?? null,
    error:
      state.error ??
      (ended ? (state.reason ?? ended.invalidResult?.error) : null) ??
      null,
    note: unreadableReviewNote(state),
    questions: state.questions ?? [],
    blocker: state.implementationReport?.blocker ?? null,
    evidence,
    continuations: (state.history ?? [])
      .filter((entry) => entry.continuation)
      .map(({ phase, attempt, continuation }) => ({
        phase,
        attempt,
        kind: continuation.kind,
        reason: continuation.reason,
        evidence: continuation.evidence.map((path) =>
          path ? resolve(stateDirectory, path) : null
        ),
      })),
    worktreePath: cleanup?.retained ? cleanup.path : null,
    // Listed before the cleanup: the cleanup deletes the task branch, which may hold the only copy of this commit.
    preserveCommand: preserveSavedCommit(state, target),
    cleanupCommand: cleanup?.cleanupCommand ?? null,
    writerIdentity: state.writerIdentity ?? null,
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

// The Sandcastle branch commands (preserve and cleanup) apply only to a Sandcastle run that names its repository and
// task branch.
function sandcastleBranchTarget(options) {
  if (options.runner !== "sandcastle") return null;
  if (!options.repositoryPath || !options.branch) return null;
  return {
    repositoryPath: resolve(options.repositoryPath),
    branch: options.branch,
  };
}

// A phase that ended after the model committed (it failed, or its result report was unusable: `invalid-result`) left
// that commit only on the local task branch (`modelWork`). The command keeps it on a local `<branch>-saved-<sha7>`
// branch the cleanup does not delete. It never writes to the remote, published or not: pushing the commit to a pull
// request is a separate, deliberate operator step.
// Null when no such phase saved a commit, or the remote already holds it.
function preserveSavedCommit(state, target) {
  if (!target) return null;
  return savedCommitCommands(state, target)?.preserve ?? null;
}

// The saved commit of an ended run and the commands that keep it: `preserve` (local only) and `push` (a remote write
// the operator runs deliberately, to the task branch's name unless `pushBranch` names the pull request's branch). Null when no phase saved a commit or the remote
// already holds it.
export function savedCommitCommands(
  state,
  { repositoryPath, branch, pushBranch = branch }
) {
  const head = (state.history ?? [])
    .filter(
      (entry) =>
        ["failed", "invalid-result"].includes(entry.status) &&
        entry.modelWork?.head
    )
    .at(-1)?.modelWork.head;
  if (!head || head === state.publication?.commit) return null;
  const repo = quote(repositoryPath);
  const name = `${branch}-saved-${head.slice(0, 7)}`;
  return {
    head,
    preserve: `git -C ${repo} branch ${quote(name)} ${quote(head)}`,
    push: `git -C ${repo} push origin ${quote(`${head}:refs/heads/${pushBranch}`)}`,
  };
}

// Sandcastle's managed worktree for a named branch lives at <repo>/.sandcastle/worktrees/<branch with / as ->.
// Sandcastle removes it on close unless it has uncommitted changes, so the removal step is only for a worktree that
// is on disk now (`retained`); the branch outlives the worktree and is always deleted.
export function sandcastleWorktree(repositoryPath, branch) {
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

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// An unreadable review that left no reviewer commit ends `human-review` (exit 0): the factory finished its own steps and
// only the verdict is missing. The pull request was neither marked ready nor edited, so the note says so; null for any
// other end.
export function unreadableReviewNote(state) {
  if (state.status !== "human-review" || !state.unreadableReview) return null;
  const pullRequest = state.publication?.pullRequest;
  const caveat = "Exit 0 here does not mean the PR is ready.";
  if (!pullRequest)
    return `review result unreadable; there is no PR, so the raw review is in this report and the run state only. ${caveat}`;
  const left =
    pullRequest.draft === true ? "PR left draft" : "PR left as it was";
  const { comment } = state.unreadableReview;
  const posted =
    comment?.status === "posted"
      ? "raw review posted on the PR"
      : `the raw review could not be posted on the PR (${comment?.error ?? "no comment was written"})`;
  return `review result unreadable; ${posted}; ${left}. ${caveat}`;
}
