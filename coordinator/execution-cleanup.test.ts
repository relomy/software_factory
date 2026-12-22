import assert from "node:assert/strict";
import test from "node:test";
import { closeExecution, CLEANUP_TIMEOUT_MS } from "./execution-cleanup.ts";

test("cleanup shares a pending close and preserves rejection across later no-op closes", async () => {
  let reject!: (reason: Error) => void;
  let calls = 0;
  const runner = {
    close() {
      calls++;
      return new Promise((_, no) => {
        reject = no;
      });
    },
  };
  const first = closeExecution(runner);
  const second = closeExecution(runner);
  await Promise.resolve();
  reject(new Error("kill sent, exit unconfirmed"));
  await assert.rejects(first, /exit unconfirmed/);
  await assert.rejects(second, /exit unconfirmed/);
  runner.close = async () => {};
  await assert.rejects(closeExecution(runner), /exit unconfirmed/);
  assert.equal(calls, 1);
});

test("bounded cleanup never treats late close resolution as termination evidence", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve!: (value?: unknown) => void;
  const runner = {
    close: () =>
      new Promise((yes) => {
        resolve = yes;
      }),
  };
  const pending = closeExecution(runner);
  await Promise.resolve();
  t.mock.timers.tick(CLEANUP_TIMEOUT_MS);
  await assert.rejects(pending, /termination is unconfirmed/);
  resolve();
  await assert.rejects(closeExecution(runner), /termination is unconfirmed/);
});

test("the sweep runs once after the close, also after a failed close, and its time stays out of the close's window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const order: string[] = [];
  let finishSweep!: () => void;
  const runner = {
    close() {
      order.push("close");
      return Promise.reject(new Error("close failed"));
    },
    sweepLeftovers() {
      order.push("sweep");
      return new Promise<void>((done) => {
        finishSweep = done;
      });
    },
  };
  const pending = closeExecution(runner);
  const settled = assert.rejects(pending, /close failed/);
  await new Promise((next) => setImmediate(next));
  // A sweep longer than the close's window does not turn the failure into a timeout, and nothing waits on its timer.
  t.mock.timers.tick(CLEANUP_TIMEOUT_MS * 2);
  finishSweep();
  await settled;
  await assert.rejects(closeExecution(runner), /close failed/);
  assert.deepEqual(order, ["close", "sweep"]);
});

test("a sweep that throws leaves a successful close successful", async () => {
  await closeExecution({
    close: () => {},
    sweepLeftovers: () => Promise.reject(new Error("sweep failed")),
  });
});
