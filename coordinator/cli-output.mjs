// Operator-facing summary of an ended run: what happened, where the evidence is, and how to clean up.
import { join, resolve } from "node:path";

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
  const cleanupCommand = `git -C ${quote(repositoryPath)} worktree remove --force ${quote(path)} && git -C ${quote(repositoryPath)} branch -D ${quote(branch)}`;
  return { path, cleanupCommand };
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
