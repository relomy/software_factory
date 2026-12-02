// The finalization of an Explore run: stops the deadline timer and the signal handlers, closes the execution,
// records the retained run head, saves the final outcome with its end fact, then ends the activity label.
// Private to `coordinator/explore.mjs`.
import { lstatSync } from "node:fs";
import { closeExecution, retainExecutionLease } from "../execution-cleanup.mjs";
import { hostGitPassthroughStderr } from "../host-git.mjs";
import { makeTreePrivate } from "../private-files.mjs";
import type { ExploreRun } from "./progress.ts";

type FinalizationRun = Pick<
  ExploreRun,
  | "state"
  | "progress"
  | "lease"
  | "statePath"
  | "activity"
  | "saveRecord"
  | "evidenceDirectory"
  | "deadline"
  | "onInterrupt"
>;

export async function finalizeExplore(run: FinalizationRun) {
  const {
    state,
    progress,
    lease,
    statePath,
    activity,
    saveRecord,
    evidenceDirectory,
    deadline,
    onInterrupt,
  } = run;
  clearTimeout(deadline);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onInterrupt);
  try {
    await closeExecution(progress.runner, {
      discard: !state.runRepository,
    });
  } catch (error) {
    state.cleanupError = String(error);
    retainExecutionLease(lease, error);
    if (state.terminationReason === "normal")
      state.terminationReason = "execution-failure";
  }
  try {
    if (state.runRepository?.status === "initialized") {
      try {
        state.runRepository.currentHead = hostGitPassthroughStderr(
          state.runRepository.repositoryPath,
          "rev-parse",
          state.runRepository.taskRef
        );
      } catch (error) {
        state.repositoryError = `Cannot record retained run head: ${(error as Error).message}`;
        if (state.terminationReason === "normal")
          state.terminationReason = "execution-failure";
      }
    }
    // Never follow a replaced root into a tree outside the retained artifacts.
    if (lstatSync(evidenceDirectory, { throwIfNoEntry: false })?.isDirectory())
      await makeTreePrivate(evidenceDirectory);
    // Cleanup and head capture are done: save the final outcome with its correlated end fact in one atomic
    // replace. A failed save throws before the removal below, which then never runs.
    state.finalEndedAt = new Date().toISOString();
    await saveRecord(statePath, `${JSON.stringify(state, null, 2)}\n`);
  } catch (error) {
    // An unsaved end fact must not be left where a later save could make it a claim.
    delete state.finalEndedAt;
    // oxlint-disable-next-line eslint/no-unsafe-finally -- A failed final-state save must override success and prevent activity-label removal.
    throw error;
  }
  // Still under the lease: end the label from the saved final-end evidence (contained; never throws).
  await activity.finalize();
}
