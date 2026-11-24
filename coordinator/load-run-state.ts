// Loads the saved run of a task, or starts a fresh one, once the retry archive (if any) is in place. `runTask` calls it
// under its lease, where this code was written.
import { readFile } from "node:fs/promises";
import { archiveRetryCandidate } from "./retry-archive.mjs";
import { resumeOrStartRun } from "./saved-run-resume.ts";
import type { RunTaskInput, RunTaskOptions } from "./run-task-types.ts";

export async function loadOrStartState(
  task: RunTaskInput,
  statePath: string,
  resumeChecks: boolean,
  coordinatorIdentity: unknown,
  executionConfig: unknown,
  intervention: unknown,
  reopenRunRepository: RunTaskOptions["reopenRunRepository"],
  suppliedSource: unknown,
  resumePublication: boolean,
  retryEnded = false,
  stateDirectory: string,
  diagnosticsRunId: string | undefined
) {
  let retryMetadata;
  const hasSavedState = await exists(statePath);
  if (hasSavedState && retryEnded) {
    retryMetadata = await archiveRetryCandidate({
      statePath,
      stateDirectory,
      taskId: task.id,
      suppliedSource,
      diagnosticsRunId,
      task,
    });
  }
  return await resumeOrStartRun({
    task,
    statePath,
    resumeChecks,
    coordinatorIdentity,
    executionConfig,
    intervention,
    reopenRunRepository,
    suppliedSource,
    resumePublication,
    retryEnded,
    diagnosticsRunId,
    hasSavedState,
    retryMetadata,
  });
}

async function exists(path: string) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}
