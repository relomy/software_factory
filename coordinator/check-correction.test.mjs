import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";

const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: {
    head: "1".repeat(40),
    specRevision: "2".repeat(40),
  },
};
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const startingCommit = task.input.head;
const implemented = "3".repeat(40);
const corrected = "4".repeat(40);
const correctedAgain = "5".repeat(40);

// Scripted runner for implementation-check correction. Checks outcomes are keyed by commit; the starting
// commit answers the coordinator's baseline re-run. Each correction moves to the next head.
function correctionRun({
  checks,
  options = {},
  implementedHead = implemented,
}) {
  return async (stateDirectory) => {
    const calls = [];
    const prompts = [];
    let nextHead = 4;
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(
            phase === "checks" ? `checks@${context.head.slice(0, 1)}` : phase
          );
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implementedHead,
              summary: "Done.",
              blocker: "check-02 is unrelated to my change",
            };
          if (phase === "checks") {
            const outcome = checks[context.head];
            if (!outcome) throw new Error(`no checks outcome ${context.head}`);
            return typeof outcome === "function" ? outcome() : outcome;
          }
          if (phase === "correction") {
            prompts.push(context.findings);
            const head = String(nextHead).repeat(40);
            nextHead += 1;
            return { result: "implemented", head };
          }
          return {
            result: "approved",
            reviewedHead: context.currentHead,
            specRevision: context.inputIdentity.specRevision,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true }, ...options }
    );
    return { state, calls, prompts };
  };
}

const failing = (...findings) => ({ result: "failed", findings });
const passed = { result: "passed" };

async function inTemporaryState(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-correction-"));
  try {
    await body(stateDirectory);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("a fresh run with an introduced check failure is corrected, then passes", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: failing("check-02 exited with code 1"),
        [corrected]: passed,
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks@3",
      "checks@1",
      "correction",
      "checks@4",
      "review",
    ]);
    // The model's "unrelated" blocker is ignored: the verified attribution reaches the prompt and the report.
    assert.deepEqual(prompts, [["[introduced] check-02 exited with code 1"]]);
    assert.match(state.report.body, /check-02: introduced/);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "check-02", attribution: "introduced" },
    ]);
  });
});

test("a setup failure in the model sandbox ends checks-failed on the starting commit before any model phase", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const calls = [];
    const state = await runTask(
      task,
      {
        async run(phase) {
          calls.push(phase);
          throw Object.assign(
            new Error(
              "Setup command failed in the model sandbox (exit code 7): npm ci"
            ),
            {
              setupFailure: {
                command: "npm ci",
                exitCode: 7,
                timedOut: false,
                output: "npm ERR! missing lockfile",
              },
            }
          );
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true } }
    );

    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "setup");
    assert.deepEqual(calls, ["readiness"]);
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
      /No changes were published\. Fix main, then re-run\./
    );
  });
});

test("a setup timeout that printed nothing says so in the report instead of showing empty output", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const timedOut = (output) =>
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
        { coordinatorIdentity, report: { local: true } }
      );
    const silent = await timedOut("");
    assert.match(silent.report.body, /timed out/);
    assert.match(silent.report.body, /No output was captured/);
    assert.deepEqual(silent.findings, [
      "setup timed out after 300000ms: npm ci",
    ]);
  });
});

const setupFinding = (code) => `setup exited with code ${code}: npm ci\nboom`;

test("a setup failure introduced at head is corrected, and the correction is re-checked from a fresh setup", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: failing(setupFinding(1)),
        [corrected]: passed,
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(calls, [
      "readiness",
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
    assert.match(state.report.body, /setup: introduced/);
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

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 0);
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "setup", attribution: "pre-existing" },
    ]);
    assert.match(state.report.body, /setup: pre-existing/);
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

test("a pre-existing check failure ends checks-failed, says main is red, and publishes nothing", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: failing("check-03 exited with code 1"),
        [implemented]: failing("check-03 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 0);
    assert.equal(calls.includes("correction"), false);
    assert.equal(calls.includes("review"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "check-03", attribution: "pre-existing" },
    ]);
    assert.match(state.report.body, /check-03: pre-existing/);
    assert.match(state.report.body, /Main is already red/);
    assert.match(state.report.body, /check-03/);
    assert.match(state.report.body, new RegExp(startingCommit));
    assert.match(
      state.report.body,
      /No changes were published\. Fix main, then re-run\./
    );
  });
});

test("an unknown check failure ends checks-failed without correction", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: () => {
          throw new Error("baseline worktree failed");
        },
        [implemented]: failing("check-01 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      {
        check: "check-01",
        attribution: "unknown",
        reason: "baseline-error",
        evidence: {
          commit: startingCommit,
          message: "baseline worktree failed",
        },
      },
    ]);
    assert.match(
      state.report.body,
      /check-01: unknown at commit 3{40}: the re-run on the starting commit 1111111 failed to complete \(baseline worktree failed\)/
    );
    assert.doesNotMatch(state.report.body, /Main is already red/);
  });
});

test("a check failure with setup failed on the starting commit is unknown, and the report names the setup command and commit", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: {
          ...failing(setupFinding(1)),
          setupFailure: {
            command: "npm ci",
            exitCode: 1,
            timedOut: false,
            output: "boom",
          },
        },
        [implemented]: failing("check-02 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      {
        check: "check-02",
        attribution: "unknown",
        reason: "baseline-setup-failed",
        evidence: { commit: startingCommit, command: "npm ci", exitCode: 1 },
      },
    ]);
    assert.match(
      state.report.body,
      /check-02: unknown at commit 3{40}: setup failed on 1111111 \(`npm ci` exited 1\), so no check ran on the starting commit/
    );
    assert.doesNotMatch(state.report.body, /Main is already red/);
  });
});

test("a check failure when the head is the starting commit is unknown with no baseline, and the report says there is nothing to compare with", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      implementedHead: startingCommit,
      checks: {
        [startingCommit]: failing("check-01 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(calls.includes("correction"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      {
        check: "check-01",
        attribution: "unknown",
        reason: "no-baseline",
        evidence: { commit: startingCommit },
      },
    ]);
    assert.match(
      state.report.body,
      /check-01: unknown at commit 1{40}: the head is the starting commit 1111111, so there is no baseline to compare with/
    );
    assert.doesNotMatch(state.report.body, /Main is already red/);
  });
});

test("a baseline that asks a question leaves a check failure unknown with that reason", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      checks: {
        [startingCommit]: { result: "question", questions: ["Which?"] },
        [implemented]: failing("check-01 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.deepEqual(state.checkAttempts[0].attribution, [
      {
        check: "check-01",
        attribution: "unknown",
        reason: "baseline-question",
        evidence: { commit: startingCommit },
      },
    ]);
  });
});

test("introduced failures are corrected first, then remaining pre-existing failures end checks-failed", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: failing("check-03 exited with code 1"),
        [implemented]: failing(
          "check-01 exited with code 1",
          "check-03 exited with code 1"
        ),
        [corrected]: failing("check-03 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(prompts, [
      [
        "[introduced] check-01 exited with code 1",
        "[pre-existing] check-03 exited with code 1",
      ],
    ]);
    assert.equal(calls.includes("review"), false);
    assert.match(state.report.body, /Main is already red/);
    assert.match(state.report.body, /Fix main, then re-run\./);
  });
});

test("a persistent introduced failure ends checks-failed after the maximum correction cycles", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: failing("check-01 exited with code 1"),
        [corrected]: failing("check-01 exited with code 1"),
        [correctedAgain]: failing("check-01 exited with code 1"),
      },
    })(stateDirectory);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.equal(calls.filter((call) => call === "correction").length, 2);
    assert.equal(calls.includes("review"), false);
  });
});

test("a hook gate failure enters correction and the corrected head passes the gate", async () => {
  const evidence = ["3333: commit-msg rejects this commit: bad subject"];
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: { [implemented]: passed, [corrected]: passed },
      options: {
        async hookGate({ head }) {
          return head === implemented
            ? { detected: true, evidence }
            : { detected: false, evidence: [] };
        },
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(prompts, [[`[hook gate] ${evidence[0]}`]]);
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks@3",
      "correction",
      "checks@4",
      "review",
    ]);
    assert.deepEqual(state.hookBypass, { detected: false, evidence: [] });
  });
});
