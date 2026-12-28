// How `update-branch` closes the execution of a phase (the checks, the conflict phase): a close that is not confirmed
// keeps the lease (ADR 0008), and a stopped run's end is saved before the close. Private to `coordinator/update-branch.ts`.
import {
  closeExecution,
  retainExecutionLease,
  type ClosableExecution,
  type CloseOptions,
} from "../execution-cleanup.ts";
import type { Lease } from "../lease.ts";

/** What of the run's record the close writes. */
interface CleanupRecord {
  cleanupError?: string;
}

/**
 * Closes an execution; a close that fails or times out keeps the lease with its error, in the lease and the record (ADR 0008).
 * `closeAfterStop` saves a stopped run's end first: the close and the sweep after it can outlast the seconds a
 * CI runner gives after a signal, and the record must not say `running` then.
 */
async function closeKeepingLease(
  execution: ClosableExecution & object,
  lease: Lease,
  saved: CleanupRecord,
  options?: CloseOptions,
) {
  try {
    await closeExecution(execution, options);
  } catch (error) {
    retainExecutionLease(lease, error);
    saved.cleanupError = lease.cleanupError;
    throw error;
  }
}

/**
 * Closes an execution of the run. A stop saves the run's end first, also one that arrives during the close, and a failed
 * save does not skip the close: the close and the sweep after it can outlast the seconds a CI runner gives after a
 * signal, and the record must not say `running` then.
 */
export async function closeAfterStop(
  execution: ClosableExecution & object,
  options: CloseOptions | undefined,
  {
    signal,
    lease,
    saved,
    saveStop,
  }: {
    signal?: AbortSignal;
    lease: Lease;
    saved: CleanupRecord;
    saveStop: () => Promise<unknown>;
  },
) {
  let savedStop: Promise<unknown> | undefined;
  const save = () => (savedStop ??= saveStop());
  const onStop = () => void save().catch(() => undefined);
  signal?.addEventListener("abort", onStop, { once: true });
  try {
    if (signal?.aborted) await save();
  } finally {
    try {
      await closeKeepingLease(execution, lease, saved, options);
    } finally {
      signal?.removeEventListener("abort", onStop);
      await savedStop;
    }
  }
}
