// A correction that completes with the head unmoved: the coordinator reruns the configured checks once on the same
// commit and lets that rerun decide, never the model's claim.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertReport,
  correctionRun,
  failing,
  implemented,
  inTemporaryState,
  passed,
  startingCommit,
} from "./check-correction-fixture.ts";

const flaky = () => {
  let runs = 0;
  return () => {
    runs += 1;
    return runs === 1 ? failing("check-02 exited with code 1") : passed;
  };
};

test("an unchanged correction reruns the checks on the same commit, and a passing rerun continues the run", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      unchangedCorrection: true,
      checks: { [startingCommit]: passed, [implemented]: flaky() },
    })(stateDirectory);
    assertReport(state);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(calls, [
      "implementation",
      "checks@3",
      "checks@1",
      "correction",
      "checks@3",
      "review",
    ]);
    assert.deepEqual(
      state.checkAttempts.map(({ result, head }) => [result, head]),
      [
        ["failed", implemented],
        ["passed", implemented],
      ],
    );
    assert.match(
      state.report.body,
      /check-02 failed, then passed on the same commit 3333333/,
    );
  });
});

test("an unchanged correction whose rerun fails ends checks-failed with no second rerun", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      unchangedCorrection: true,
      checks: {
        [startingCommit]: passed,
        [implemented]: failing("check-02 exited with code 1"),
      },
    })(stateDirectory);
    assertReport(state);

    assert.equal(state.status, "checks-failed");
    assert.equal(calls.filter((call) => call === "correction").length, 1);
    assert.equal(calls.filter((call) => call === "checks@3").length, 2);
    assert.equal(calls.includes("review"), false);
    assert.match(state.report.body, /check-02 fails on 3333333/);
    assert.match(state.report.body, /the correction made no change/);
  });
});
