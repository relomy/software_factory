// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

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
  const last = state.history?.at(-1);
  const evidence = (last?.evidence ?? []).map((item) =>
    resolve(stateDirectory, item.path)
  );
  const cleanup =
    options.runner === "sandcastle" && options.repositoryPath && options.branch
      ? sandcastleWorktree(resolve(options.repositoryPath), options.branch)
      : undefined;
  return {
    taskId: state.taskId,
    status: state.status,
    phase: state.failedPhase ?? last?.phase ?? null,
    error: state.error ?? null,
    questions: state.questions ?? [],
    blocker: state.implementationReport?.blocker ?? null,
    evidence,
    worktreePath: cleanup?.retained ? cleanup.path : null,
    // Listed before the cleanup: the cleanup deletes the task branch, which may hold the only copy of this commit.
    preserveCommand: preserveSavedCommit(state, options),
    cleanupCommand: cleanup?.cleanupCommand ?? null,
    writerIdentity: state.writerIdentity ?? null,
    correctionCycles: state.correctionCycles,
    currentHead: state.currentHead,
    reviewedHeads: state.reviewedHeads,
    stateFile: resolve(stateDirectory, `${state.taskId}.json`),
  };
}

// A phase that failed after the model committed left that commit only on the local task branch (`modelWork`).
// With a published branch the command pushes it there, guarded by the commit the run published so a branch that
// has moved since is refused; without one it keeps the commit on a local branch the cleanup does not delete.
// Null when no failed phase saved a commit, or the remote already holds it.
function preserveSavedCommit(state, options) {
  if (options.runner !== "sandcastle" || !options.repositoryPath) return null;
  const saved = (state.history ?? [])
    .filter((entry) => entry.status === "failed" && entry.modelWork?.head)
    .at(-1)?.modelWork.head;
  const published = state.publication;
  if (!saved || saved === published?.commit) return null;
  const repo = quote(resolve(options.repositoryPath));
  if (published?.branch) {
    const ref = `refs/heads/${published.branch}`;
    return `git -C ${repo} push --force-with-lease=${quote(`${ref}:${published.commit}`)} origin ${quote(`${saved}:${ref}`)}`;
  }
  if (!options.branch) return null;
  return `git -C ${repo} branch ${quote(`${options.branch}-saved`)} ${quote(saved)}`;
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
