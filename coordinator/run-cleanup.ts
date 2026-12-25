// How a run releases what it acquired, in policy order: close the execution (retaining exclusion when that cannot be
// confirmed), end the activity label, release the lease, report the terminal observation, then flush the observer within
// one deadline. `runTask` calls it from its `finally`, so it runs whether the run ended, threw or was aborted.
import {
  closeExecution,
  retainExecutionLease,
  type ClosableExecution,
} from "./execution-cleanup.ts";
import type { admitActivity } from "./activity.ts";
import { persist } from "./run-persistence.ts";
import { terminalObservations } from "./run-outcome.ts";
import { releaseLease, type Lease } from "./lease.ts";
import { publicationIntent } from "./recovery-classification.ts";
import type { RunObserver } from "./run-task-types.ts";
import { pruneFinishedRun } from "./prune.ts";
import type { SavedRun } from "./saved-run-resume.ts";

interface CleanupScope {
  phaseRunner: ClosableExecution & object;
  lock: Lease;
  state: SavedRun | undefined;
  statePath: string;
  activity: Awaited<ReturnType<typeof admitActivity>> | undefined;
  task: { id: string };
  stateDirectory: string;
  removeRunOutput?: (path: string) => Promise<void>;
  options: { observer?: Pick<RunObserver, "flush"> };
  observe: (kind: string, facts: object) => void;
  observationIdentity: () => object;
  /** The run ended on a refusal of its request, which labels nothing for a run that never started. */
  refused?: boolean;
}

export async function cleanUpRun({
  phaseRunner,
  lock,
  state,
  statePath,
  activity,
  task,
  stateDirectory,
  removeRunOutput,
  options,
  observe,
  observationIdentity,
  refused,
}: CleanupScope) {
  try {
    await closeExecution(phaseRunner);
    // Closed, and still under the lease: a published run's regenerable output goes (contained; never throws).
    if (state)
      await pruneFinishedRun({
        stateDirectory,
        taskId: task.id,
        state,
        remove: removeRunOutput,
      });
  } catch (error) {
    retainExecutionLease(lock, error);
    if (state) {
      state.cleanupError = lock.cleanupError;
      await persist(statePath, state);
    }
    // oxlint-disable-next-line eslint/no-unsafe-finally -- Unconfirmed cleanup must override the run result and retain exclusion.
    throw error;
  } finally {
    try {
      // Still under the lease: end the label from the saved terminal outcome (contained; never throws).
      if (!state?.cleanupError || !publicationIntent(state))
        await activity?.finalize({ refused });
    } finally {
      try {
        await releaseLease(lock, task.id);
      } finally {
        if (state && terminalObservations.has(state))
          observe("run", {
            ...observationIdentity(),
            ...terminalObservations.get(state),
          });
        // One overall shutdown deadline, including arbitrary observer failures.
        let timer;
        try {
          await Promise.race([
            Promise.resolve().then(() => options.observer?.flush?.()),
            new Promise((fulfill) => {
              timer = setTimeout(fulfill, 1950);
              // Keep this bounded wait alive until the caller can finalize
              // its result and exit code, even after the run deadline fired.
            }),
          ]);
        } catch {
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }
}
