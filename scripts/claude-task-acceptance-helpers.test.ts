import assert from "node:assert/strict";
import test from "node:test";
import {
  induceCheckFailure,
  verifyTask,
  describeCleanup,
} from "./claude-task-acceptance.ts";

type Context = Parameters<ReturnType<typeof induceCheckFailure>["run"]>[1];

function contextAt(head?: string): Context {
  return {
    observation: undefined,
    recordSourceGitNotes: () => {},
    captureEvidence: async () => undefined,
    ...(head === undefined ? {} : { head }),
  };
}

test("cleanup evidence distinguishes a returned outcome from an exception", () => {
  assert.equal(describeCleanup(undefined), "engine close outcome unobserved");
  assert.equal(
    describeCleanup({ cleanupError: "close failed" }),
    "engine recorded cleanup failure",
  );
  const returned = { status: "human-review" };
  assert.equal(
    describeCleanup(returned),
    "engine close returned under ADR 0008 best effort; descendants unconfirmed",
  );
});

test("only the first successful check is induced; other phases and close pass through", async () => {
  const seen: unknown[] = [];
  const runner = induceCheckFailure({
    async run(phase, context) {
      seen.push([phase, context.head]);
      return { result: phase === "checks" ? "passed" : "implemented" };
    },
    async close() {
      seen.push("close");
    },
  });
  assert.equal(
    (await runner.run("implementation", contextAt())).result,
    "implemented",
  );
  assert.equal((await runner.run("checks", contextAt("new"))).result, "failed");
  assert.equal(
    (await runner.run("checks", contextAt("base"))).result,
    "passed",
  );
  await runner.close();
  assert.deepEqual(seen, [
    ["implementation", undefined],
    ["checks", "new"],
    ["checks", "base"],
    "close",
  ]);
  assert.equal(runner.calls[1]?.actual.result, "passed");
});

test("validation rejects an absent correction and accepts the complete phase sequence", () => {
  const calls = [
    "implementation",
    "checks",
    "checks",
    "correction",
    "checks",
    "review",
  ].map((phase) => ({ phase, actual: { result: "passed" } }));
  const state = {
    status: "human-review",
    correctionCycles: 1,
    checkAttempts: [{ attribution: [{ attribution: "introduced" }] }],
  };
  verifyTask(state, calls);
  assert.throws(() => verifyTask({ ...state, correctionCycles: 0 }, calls));
  assert.throws(() => verifyTask(state, calls.slice(0, -1)));
});
