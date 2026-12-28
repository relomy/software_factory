// A run stopped by a signal, then its runner's close: a close that fails or times out keeps the lease with
// `cleanupError`, and a confirmed close releases it (ADR 0008). Implement and Review both end through `runTask` and
// `cleanUpRun` with the same `signal` that `installRunAbort` aborts, so one set of tests through `runTask` covers both
// commands; `update-branch` and Explore have their own (`update-branch-signal.test.ts`, `explore-signal-close.test.ts`).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { CLEANUP_TIMEOUT_MS } from "./execution-cleanup.ts";
import { runTask } from "./engine.ts";
import { coordinatorIdentity, task } from "./engine-fixtures.ts";
import { acquireLease, releaseLease } from "./lease.ts";

// Runs the task until its phase is stopped by an abort, with `close` as the runner's close.
function stopped(directory: string, close: () => unknown) {
  const controller = new AbortController();
  const running = runTask(
    task,
    {
      run: () =>
        new Promise((_resolve, reject) => {
          controller.abort(new Error("Received SIGTERM"));
          reject(controller.signal.reason);
        }),
      close,
    },
    directory,
    { coordinatorIdentity, signal: controller.signal },
  );
  return running;
}

async function withDirectory(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-signal-close-"));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function assertLeaseKept(directory: string, message: RegExp) {
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/u,
  );
  const lock = readJson(
    await readFile(join(directory, "active-task.lock"), "utf8"),
  );
  assert.ok(isRecord(lock) && typeof lock.cleanupError === "string");
  assert.match(lock.cleanupError, message);
  const saved = readJson(
    await readFile(join(directory, `${task.id}.json`), "utf8"),
  );
  assert.ok(isRecord(saved) && typeof saved.cleanupError === "string");
  assert.match(saved.cleanupError, message);
}

test("a close that fails after a signal keeps the lease with cleanupError", () =>
  withDirectory(async (directory) => {
    await assert.rejects(
      stopped(directory, () => Promise.reject(new Error("children may run"))),
      /children may run/u,
    );
    await assertLeaseKept(directory, /children may run/u);
  }));

test("a close that times out after a signal keeps the lease with cleanupError", (t) =>
  withDirectory(async (directory) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const closing = Promise.withResolvers<void>();
    const running = stopped(directory, () => {
      closing.resolve();
      return new Promise(() => {});
    });
    await closing.promise;
    t.mock.timers.tick(CLEANUP_TIMEOUT_MS);
    await assert.rejects(running, /termination is unconfirmed/u);
    await assertLeaseKept(directory, /termination is unconfirmed/u);
  }));

test("a confirmed close after a signal releases the lease", () =>
  withDirectory(async (directory) => {
    await assert.rejects(
      stopped(directory, () => Promise.resolve()),
      /Received SIGTERM/u,
    );
    const next = await acquireLease(directory, "next");
    await releaseLease(next, "next");
  }));
