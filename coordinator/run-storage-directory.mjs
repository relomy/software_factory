import { resolve } from "node:path";

export function runStorageDirectory({
  stateDirectory,
  taskId,
  runId,
  retry = false,
}) {
  const name = retry ? `${taskId}-${runId}` : taskId;
  return resolve(stateDirectory, "runtime", name);
}
