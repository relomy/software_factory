// The abort every supervised run shares (Review, Implement, `update-branch`): signals and the overall deadline stop
// the work, and the handlers and the timer go when the run ends.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { installRunAbort } from "./run-abort.ts";
import { stopCodeOf } from "./stop-code.ts";

const handlers = () => [
  process.listenerCount("SIGINT"),
  process.listenerCount("SIGTERM"),
];

for (const name of ["SIGINT", "SIGTERM"] as const)
  test(`${name} aborts the signal with its name, tells the caller first, and is consumed once`, () => {
    const baseline = handlers();
    const told: string[] = [];
    const abort = installRunAbort({
      deadlineMinutes: 30,
      onSignal: (received) => told.push(received),
    });
    try {
      process.emit(name);
      assert.equal(abort.signal.aborted, true);
      assert.equal((abort.signal.reason as Error).message, `Received ${name}`);
      assert.deepEqual(told, [name]);
    } finally {
      abort.dispose();
    }
    assert.deepEqual(handlers(), baseline);
  });

test("the deadline aborts with the timeout stop code, and dispose cancels it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const late = installRunAbort({ deadlineMinutes: 2 });
    mock.timers.tick(119_000);
    assert.equal(late.signal.aborted, false);
    mock.timers.tick(1_000);
    assert.equal(late.signal.aborted, true);
    assert.equal(stopCodeOf(late.signal.reason), "timeout");
    assert.match(
      (late.signal.reason as Error).message,
      /exceeded its deadline/u,
    );
    late.dispose();

    const ended = installRunAbort({ deadlineMinutes: 1 });
    ended.dispose();
    mock.timers.tick(120_000);
    assert.equal(ended.signal.aborted, false);
  } finally {
    mock.timers.reset();
  }
});
