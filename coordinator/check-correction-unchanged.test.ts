// A correction that completes with the head unmoved: the coordinator reruns the configured checks once on the same
// commit and lets that rerun decide, never the model's claim.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import type { PhaseContext } from "./run-task-types.ts";
import {
  assertReport,
  coordinatorIdentity,
  corrected,
  correctionRun,
  failing,
  implemented,
  inTemporaryState,
  passed,
  setupFinding,
  startingCommit,
  task,
} from "./check-correction-fixture.ts";

// The outcomes of successive checks runs on one commit; the last one repeats.
const inTurn = (...outcomes: Record<string, unknown>[]) => {
  let runs = 0;
  return () => {
    const outcome = outcomes[Math.min(runs, outcomes.length - 1)];
    assert.ok(outcome);
    runs += 1;
    return outcome;
  };
};

const exited = (...checks: number[]) =>
  failing(...checks.map((check) => `check-0${check} exited with code 1`));

const flaky = () => inTurn(exited(2), passed);

const blamed = (check: string, head: string) =>
  new RegExp(
    `${check} fails on ${head} and passes on the starting commit, so this run broke it`,
    "u",
  );

// Resumes the run saved in `stateDirectory` at its checks, which return `outcome` at the saved head.
async function resume(
  stateDirectory: string,
  outcome: Record<string, unknown>,
) {
  const calls: string[] = [];
  const state = await runTask(
    task,
    {
      async run(phase: string, context: PhaseContext) {
        if (context.baseline) return passed;
        calls.push(phase);
        if (phase === "checks") return outcome;
        assert.equal(phase, "review");
        return { result: "reviewed", reviewedHead: context.currentHead };
      },
    },
    stateDirectory,
    { coordinatorIdentity, resumeChecks: true, report: { local: true } },
  );
  assertReport(state);
  return { state, calls };
}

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

test("a second unchanged correction in one run does not rerun the checks again", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const reviewed = "6".repeat(40);
    const calls: string[] = [];
    let flakes = 0;
    const run = runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          calls.push(
            phase === "checks" ? `checks@${context.head?.slice(0, 1)}` : phase,
          );
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              summary: "Done.",
            };
          if (phase === "checks") {
            // Each head fails once, then passes: a flake on the implemented head and another on the reviewer's.
            if (context.head === startingCommit) return passed;
            flakes += 1;
            return flakes % 2 === 1
              ? failing(`check-0${flakes} exited with code 1`)
              : passed;
          }
          if (phase === "correction")
            return { result: "implemented", head: context.currentHead };
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: reviewed,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true } },
    );
    await assert.rejects(run, /Correction must produce a new head/u);

    assert.equal(calls.filter((call) => call === "correction").length, 2);
    assert.equal(calls.filter((call) => call === "checks@6").length, 1);
  });
});

test("the report lists no correction commit and no blame for a flake that passed its rerun", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      unchangedCorrection: true,
      checks: { [startingCommit]: passed, [implemented]: flaky() },
    })(stateDirectory);
    assertReport(state);

    assert.doesNotMatch(state.report.body, /Correction commit/);
    assert.doesNotMatch(state.report.body, /this run broke it/);
    assert.match(state.report.body, /Implementation commit: 3{40}/);
    assert.match(
      state.report.body,
      /check-02 failed, then passed on the same commit 3333333/,
    );
  });
});

test("a later failure after a flake passed its rerun does not say the correction made no change", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const reviewed = "6".repeat(40);
    let flakes = 0;
    let nextHead = 7;
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              summary: "Done.",
            };
          if (phase === "checks") {
            if (context.head === startingCommit) return passed;
            // The implemented head fails once and passes its rerun; every later head fails.
            if (context.head === implemented) {
              flakes += 1;
              return flakes === 1 ? failing("check-02 flaked") : passed;
            }
            return failing("check-03 is broken");
          }
          if (phase === "correction") {
            if (context.currentHead === implemented)
              return { result: "implemented", head: context.currentHead };
            const head = String(nextHead).repeat(40);
            nextHead += 1;
            return { result: "implemented", head };
          }
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: reviewed,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true } },
    );
    assertReport(state);

    assert.equal(state.status, "checks-failed");
    assert.match(state.report.body, /check-03 fails on 6666666/);
    assert.doesNotMatch(state.report.body, /the correction made no change/);
  });
});

test("a check that passed in the rerun is named flaky and not blamed, while the others still are", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      unchangedCorrection: true,
      checks: {
        [startingCommit]: passed,
        [implemented]: inTurn(exited(1, 2), exited(2, 3)),
      },
    })(stateDirectory);
    assertReport(state);

    assert.equal(state.status, "checks-failed");
    assert.match(
      state.report.body,
      /check-01 failed, then passed on the same commit 3333333 \(failed on attempt 1, passed on attempt 2;/,
    );
    assert.doesNotMatch(state.report.body, blamed("check-01", "3333333"));
    assert.match(state.report.body, blamed("check-02", "3333333"));
    assert.match(state.report.body, blamed("check-03", "3333333"));
    assert.doesNotMatch(state.report.body, /check-0[23] failed, then passed/);
  });
});

test("a rerun that failed in setup shows no check passing", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      unchangedCorrection: true,
      checks: {
        [startingCommit]: passed,
        [implemented]: inTurn(exited(2), failing(setupFinding(1))),
      },
    })(stateDirectory);
    assertReport(state);

    assert.match(state.report.body, blamed("check-02", "3333333"));
    assert.doesNotMatch(state.report.body, /failed, then passed/);
  });
});

test("a resume that passes after a failed rerun blames no check and words the line from all its attempts", async () => {
  await inTemporaryState(async (stateDirectory) => {
    await correctionRun({
      unchangedCorrection: true,
      checks: { [startingCommit]: passed, [implemented]: exited(2) },
    })(stateDirectory);

    const { state } = await resume(stateDirectory, passed);

    assert.equal(state.status, "human-review");
    assert.doesNotMatch(state.report.body, /this run broke it/);
    assert.match(
      state.report.body,
      /check-02 failed, then passed on the same commit 3333333 \(failed on attempts 1 and 2, passed on attempt 3;/,
    );
  });
});

test("a resume that fails again does not correct and does not say the checks were not rerun", async () => {
  await inTemporaryState(async (stateDirectory) => {
    await correctionRun({
      unchangedCorrection: true,
      checks: { [startingCommit]: passed, [implemented]: exited(2) },
    })(stateDirectory);

    const { state, calls } = await resume(stateDirectory, exited(2));

    assert.equal(state.status, "checks-failed");
    assert.deepEqual(calls, ["checks"]);
    assert.match(state.report.body, /the correction made no change/);
    assert.doesNotMatch(state.report.body, /not rerun a second time/);
  });
});

test("a failed rerun after the last correction of the budget is saved as the budget spent", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      unchangedCorrection: corrected,
      checks: {
        [startingCommit]: passed,
        [implemented]: exited(2),
        [corrected]: exited(2),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.equal(state.reasonKind, "correction-budget-spent");
  });
});

test("a hook-gate correction that changes nothing fails the run", async () => {
  await inTemporaryState(async (stateDirectory) => {
    // The gate rejects only once, so an accepted unchanged correction would let the run reach review.
    let runs = 0;
    const run = correctionRun({
      unchangedCorrection: true,
      checks: { [startingCommit]: passed, [implemented]: passed },
      options: {
        hookGate: async () => ({
          detected: (runs += 1) === 1,
          evidence: ["hook rejection"],
          hookChanges: [],
        }),
      },
    })(stateDirectory);

    await assert.rejects(run, /Correction must produce a new head/u);
  });
});

test("a failure on a later commit that was then corrected is still blamed on the run", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const reviewed = "6".repeat(40);
    const heads: Record<string, () => Record<string, unknown>> = {
      [startingCommit]: () => passed,
      [implemented]: flaky(),
      [reviewed]: () => exited(2),
      [corrected]: () => passed,
    };
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              summary: "Done.",
            };
          if (phase === "checks") return heads[context.head ?? ""]?.();
          if (phase === "correction")
            return {
              result: "implemented",
              head:
                context.currentHead === implemented ? implemented : corrected,
            };
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: reviewed,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true } },
    );
    assertReport(state);

    assert.equal(state.status, "human-review");
    assert.match(state.report.body, blamed("check-02", "6666666"));
    assert.doesNotMatch(state.report.body, /same commit 6666666/);
  });
});
