// Deterministic file barriers for the two-process tests: a child announces it reached a point with one file and
// continues when the test creates another, so no timing decides the outcome. A generous timeout turns a lost
// release into a visible failure rather than a hung test run. Not a test file.
import { existsSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";

export const BARRIER_TIMEOUT_MS = 60_000;
const POLL_MS = 10;

const pause = () =>
  new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

/** Resolves when `path` exists; rejects after `timeoutMs`. */
export async function waitForFile(
  path: string,
  { timeoutMs = BARRIER_TIMEOUT_MS }: { timeoutMs?: number } = {}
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

/**
 * The child side: `barrier(point)` does nothing unless `point` is in `points`; otherwise it writes
 * `<name>.<point>.reached` and waits for `<name>.<point>.release`.
 */
export interface FileBarrierOptions {
  // The directory both processes share.
  shared: string;
  name: string;
  points: ReadonlySet<string>;
  timeoutMs?: number;
}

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
      String(process.pid)
    );
    const release = join(shared, `${name}.${point}.release`);
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(release)) {
      if (Date.now() >= deadline)
        throw new Error(
          `Timed out after ${timeoutMs} ms waiting for ${release}`
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll after each delay until the previous filesystem observation changes.
      await pause();
    }
  };
}
