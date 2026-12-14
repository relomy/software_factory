import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import {
  BARRIER_TIMEOUT_MS,
  createFileBarrier,
  POLL_MS,
  waitForFile,
} from "./file-barrier.ts";

async function withShared(body: (shared: string) => Promise<void>) {
  const shared = await mkdtemp(join(tmpdir(), "factory-file-barrier-"));
  try {
    await body(shared);
  } finally {
    await rm(shared, { recursive: true, force: true });
  }
}

// The barrier blocks this thread, so the release comes from a worker thread, as it would from the test process.
// The worker writes the release only once the reached file exists, and reports what that file said.
const releaser = `
const { workerData, parentPort } = require("node:worker_threads");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + workerData.timeoutMs;
while (!existsSync(workerData.reached)) {
  if (Date.now() >= deadline) throw new Error("the barrier never reached its point");
  Atomics.wait(sleeper, 0, 0, workerData.pollMs);
}
const reached = readFileSync(workerData.reached, "utf8");
writeFileSync(workerData.release, "");
parentPort.postMessage(reached);
`;

function releaseFromAnotherThread(shared: string) {
  const worker = new Worker(releaser, {
    eval: true,
    workerData: {
      reached: join(shared, "p1.here.reached"),
      release: join(shared, "p1.here.release"),
      timeoutMs: BARRIER_TIMEOUT_MS,
      pollMs: POLL_MS,
    },
  });
  return once(worker, "message").then(([reached]) => reached as string);
}

test("a barrier announces itself with a reached file and continues once released", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["here"]),
    });
    const reached = releaseFromAnotherThread(shared);
    await barrier("here");
    assert.equal(await reached, String(process.pid));
  }));

test("a paused process runs none of its timers until it is released", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["here"]),
    });
    // Due at once: it stands for a production budget that expires while the process is paused.
    let fired = false;
    const timer = setTimeout(() => (fired = true), 0);
    const reached = releaseFromAnotherThread(shared);
    await barrier("here");
    assert.equal(fired, false);
    clearTimeout(timer);
    await reached;
  }));

test("a point that is not named is never a barrier", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["other"]),
      timeoutMs: 50,
    });
    await barrier("here");
    await assert.rejects(readFile(join(shared, "p1.here.reached")), {
      code: "ENOENT",
    });
  }));

test("a barrier that is never released fails after its timeout instead of hanging", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["here"]),
      timeoutMs: 50,
    });
    await assert.rejects(
      barrier("here"),
      /50 ms waiting for .*p1\.here\.release/,
    );
  }));

test("waiting for a file that never appears fails after its timeout", () =>
  withShared(async (shared) => {
    await assert.rejects(
      waitForFile(join(shared, "never"), { timeoutMs: 50 }),
      /50 ms waiting for .*never/,
    );
  }));
