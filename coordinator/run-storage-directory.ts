import { resolve } from "node:path";

export function runStorageDirectory({
  stateDirectory,
  taskId,
  runId,
  retry = false,
}: {
  stateDirectory: string;
  taskId: string;
  runId?: string;
  retry?: boolean;
}): string {
  const name = retry ? `${taskId}-${runId}` : taskId;
  return resolve(stateDirectory, "runtime", name);
}

/**
 * The run's inputs folder: the images of its issue, downloaded by the coordinator and mounted read-only in the model
 * sandboxes. Beside the runtime directory, never inside it (which the sandbox may write) or the worktree, and apart from
 * the screenshots and evidence a run produces.
 */
export function inputsDirectoryOf(stateDirectory: string, taskId: string) {
  return resolve(stateDirectory, "inputs", taskId);
}
