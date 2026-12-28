// The finalization of an Explore run: stops the deadline timer, saves the termination reason, closes the execution,
// records the retained run head, saves the final outcome with its end fact, then removes a successfully finished run's dependency output and ends the activity label.
// Private to `coordinator/explore.ts`.
import { lstatSync } from "node:fs";
import { closeExecution, retainExecutionLease } from "../execution-cleanup.ts";
import { hostGitPassthroughStderr } from "../host-git.ts";
import { makeTreePrivate } from "../private-files.ts";
import { pruneFinishedRun } from "../prune.ts";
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
  | "directory"
  | "id"
> & { removeRunOutput?: ((path: string) => Promise<void>) | undefined };

// The interrupt handlers belong to `runExploreCommand`, which keeps them until after the lease is released.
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
    directory,
    id,
    removeRunOutput,
  } = run;
  clearTimeout(deadline);
  // The termination reason is saved before the close and the sweep after it, which can outlast the seconds a runner
  // gives after a signal: a kill in between leaves a record that says how the run ended. The end fact, the label and
  // the lease wait for the confirmed close. A failed save here is not final: the save below is the one that must work.
  await saveRecord(statePath, `${JSON.stringify(state, null, 2)}\n`).catch(
    () => undefined,
  );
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
          state.runRepository.taskRef,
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
    throw error;
  }
  // Saved as finished and still under the lease: a successfully finished run's regenerable output goes, by the rule
  // `prune` selects with (contained; never throws).
  await pruneFinishedRun({
    stateDirectory: directory,
    taskId: id,
    state: state as never,
    remove: removeRunOutput,
  });
  // Still under the lease: end the label from the saved final-end evidence (contained; never throws).
  await activity.finalize();
}
