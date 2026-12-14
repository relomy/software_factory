// Deterministic file barriers for the two-process tests: a child announces it reached a point with one file and
// continues when the test creates another, so no timing decides the outcome. A generous timeout turns a lost
// release into a visible failure rather than a hung test run. Not a test file.
import { existsSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";

export const BARRIER_TIMEOUT_MS = 60_000;
export const POLL_MS = 10;

const pause = () =>
  new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

/** Resolves when `path` exists; rejects after `timeoutMs`. */
export async function waitForFile(
  path: string,
  { timeoutMs = BARRIER_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll after each delay until the previous filesystem observation changes.
      await access(path);
      return;
    } catch {
      if (Date.now() >= deadline)
        throw new Error(`Timed out after ${timeoutMs} ms waiting for ${path}`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll after each delay until the previous filesystem observation changes.
      await pause();
    }
  }
}

// Nothing ever notifies this cell, so each wait on it sleeps the whole thread for POLL_MS.
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export interface FileBarrierOptions {
  // The directory both processes share.
  shared: string;
  name: string;
  points: ReadonlySet<string>;
  timeoutMs?: number;
}

/**
 * The child side: `barrier(point)` does nothing unless `point` is in `points`; otherwise it writes
 * `<name>.<point>.reached` and waits for `<name>.<point>.release`.
 *
 * The wait blocks the child's event loop, so no timer of the paused process fires before release or the barrier's
 * own timeout. The production code under a barrier has its own clocks (the 10 s label synchronization budget, the 30 s
 * cleanup window); a pause that let them run ended itself and released the lease mid-test (#764). A clock that
 * started before the pause still counts it, though: its overdue timer fires as soon as the released event loop
 * reaches its timers. A barrier inside such a budget therefore holds only when the step it guards follows without
 * waiting on I/O; otherwise place it before the budget starts. The process that releases the barrier must be another
 * process or thread.
 */
export function createFileBarrier({
  shared,
  name,
  points,
  timeoutMs = BARRIER_TIMEOUT_MS,
}: FileBarrierOptions): (point: string) => Promise<void> {
  return async function barrier(point: string): Promise<void> {
    if (!points.has(point)) return;
    writeFileSync(
      join(shared, `${name}.${point}.reached`),
      String(process.pid),
    );
    const release = join(shared, `${name}.${point}.release`);
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(release)) {
      if (Date.now() >= deadline)
        throw new Error(
          `Timed out after ${timeoutMs} ms waiting for ${release}`,
        );
      Atomics.wait(sleeper, 0, 0, POLL_MS);
    }
  };
}
