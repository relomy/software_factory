// Deterministic file barriers for the two-process tests: a child announces it reached a point with one file and
// continues when the test creates another, so no timing decides the outcome. A generous timeout turns a lost
// release into a visible failure rather than a hung test run. Not a test file.
import { existsSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";

export const BARRIER_TIMEOUT_MS = 60_000;
const POLL_MS = 10;

const pause = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));

/** Resolves when `path` exists; rejects after `timeoutMs`. */
export async function waitForFile(
  path,
  { timeoutMs = BARRIER_TIMEOUT_MS } = {}
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {
      if (Date.now() >= deadline)
        throw new Error(`Timed out after ${timeoutMs} ms waiting for ${path}`);
      await pause();
    }
  }
}

/**
 * The child side: `barrier(point)` does nothing unless `point` is in `points`; otherwise it writes
 * `<name>.<point>.reached` and waits for `<name>.<point>.release`.
 */
export function createFileBarrier({
  shared,
  name,
  points,
  timeoutMs = BARRIER_TIMEOUT_MS,
}) {
  return async function barrier(point) {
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
      await pause();
    }
  };
}
