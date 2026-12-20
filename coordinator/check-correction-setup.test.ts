// Setup failures in check correction: in the model sandbox before any phase, timed out with no output, introduced at
// head, on the starting commit too, and with an erroring baseline.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  assertCheckAttempt,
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

test("a setup failure in the model sandbox ends checks-failed on the starting commit before any model phase", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const calls: string[] = [];
    const state = await runTask(
      task,
      {
        async run(phase) {
          calls.push(phase);
          throw Object.assign(
            new Error(
              "Setup command failed in the model sandbox (exit code 7): npm ci",
            ),
            {
              setupFailure: {
                command: "npm ci",
                exitCode: 7,
                timedOut: false,
                output: "npm ERR! missing lockfile",
              },
            },
          );
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true } },
    );
    assertReport(state);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "setup");
    assert.deepEqual(calls, ["implementation"]);
    assert.deepEqual(state.setupFailure, {
      command: "npm ci",
      exitCode: 7,
      timedOut: false,
      output: "npm ERR! missing lockfile",
      commit: startingCommit,
    });
    assert.match(state.report.body, /Main is already red: setup fails/);
    assert.match(state.report.body, new RegExp(startingCommit));
    assert.match(state.report.body, /`npm ci`/);
    assert.match(state.report.body, /exit code 7/);
    assert.match(state.report.body, /npm ERR! missing lockfile/);
    assert.match(state.report.body, /The model was not invoked/);
    assert.match(
      state.report.body,
      /No changes were published\. Fix main, then re-run\./,
    );
  });
});

test("a setup timeout that printed nothing says so in the report instead of showing empty output", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const timedOut = (output: string) =>
      runTask(
        task,
        {
          async run() {
            throw Object.assign(new Error("Setup command timed out"), {
              setupFailure: {
                command: "npm ci",
                exitCode: null,
                timedOut: true,
                timeoutMs: 300000,
                output,
              },
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity, report: { local: true } },
      );
    const silent = await timedOut("");
    assertReport(silent);
    assert.match(silent.report.body, /timed out/);
    assert.match(silent.report.body, /No output was captured/);
    assert.deepEqual(silent.findings, [
      "setup timed out after 300000ms: npm ci",
    ]);
  });
});

test("a setup failure introduced at head is corrected, and the correction is re-checked from a fresh setup", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: failing(setupFinding(1)),
        [corrected]: passed,
      },
    })(stateDirectory);
    assertReport(state);
    assertCheckAttempt(state);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(calls, [
      "implementation",
      "checks@3",
      "checks@1",
      "correction",
      "checks@4",
      "review",
    ]);
    assert.deepEqual(prompts, [[`[introduced] ${setupFinding(1)}`]]);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "setup", attribution: "introduced" },
    ]);
    assert.match(
      state.report.body,
      /^- Setup fails on 3333333 and passes on the starting commit, so this run broke it\.$/m,
    );
  });
});

test("a setup failure on the starting commit too ends checks-failed as main red, with no correction", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: failing(setupFinding(1)),
        [implemented]: failing(setupFinding(1)),
      },
    })(stateDirectory);
    assertReport(state);
    assertCheckAttempt(state);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 0);
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "setup", attribution: "pre-existing" },
    ]);
    assert.match(
      state.report.body,
      /^- Setup fails on 3333333 and already failed on the starting commit, so it was not corrected\.$/m,
    );
    assert.match(state.report.body, /Main is already red/);
  });
});

test("a baseline that errors leaves a setup failure unknown and ends checks-failed", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: () => {
          throw new Error("baseline worktree failed");
        },
        [implemented]: failing(setupFinding(1)),
      },
    })(stateDirectory);
    assertCheckAttempt(state);

    assert.equal(state.status, "checks-failed");
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      {
        check: "setup",
        attribution: "unknown",
        reason: "baseline-error",
        evidence: {
          commit: startingCommit,
          message: "baseline worktree failed",
        },
      },
    ]);
  });
});
