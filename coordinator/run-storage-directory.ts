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
