// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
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
  const worktree =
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
    worktreePath: worktree?.path ?? null,
    cleanupCommand: worktree?.cleanupCommand ?? null,
    writerIdentity: state.writerIdentity ?? null,
    correctionCycles: state.correctionCycles,
    currentHead: state.currentHead,
    reviewedHeads: state.reviewedHeads,
    stateFile: resolve(stateDirectory, `${state.taskId}.json`),
  };
}

// Sandcastle's managed worktree for a named branch lives at <repo>/.sandcastle/worktrees/<branch with / as ->.
export function sandcastleWorktree(repositoryPath, branch) {
  const path = join(
    repositoryPath,
    ".sandcastle",
    "worktrees",
    branch.replaceAll("/", "-")
  );
  // Three independent steps joined by ";" (never "&&") so one step's failure cannot block the next.
  // Steps 1 and 3 fail when the worktree or branch is already gone, so they tolerate that with "|| true".
  const repo = quote(repositoryPath);
  const cleanupCommand = [
    `git -C ${repo} worktree remove --force ${quote(path)} || true`,
    `git -C ${repo} worktree prune`,
    `git -C ${repo} branch -D ${quote(branch)} || true`,
  ].join("; ");
  return { path, cleanupCommand };
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
