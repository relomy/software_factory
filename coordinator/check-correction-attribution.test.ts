// Check failures and their attribution: introduced failures are corrected, pre-existing and unknown ones end
// checks-failed with the reason in the report, and the hook gate enters correction.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  assertCheckAttempt,
  assertReport,
  corrected,
  correctedAgain,
  correctionRun,
  failing,
  implemented,
  inTemporaryState,
  passed,
  setupFinding,
  startingCommit,
  task,
} from "./check-correction-fixture.ts";
import { fields } from "./shape-parsers.ts";

test("a fresh run with an introduced check failure is corrected, then passes", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: failing("check-02 exited with code 1"),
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
    // The model's "unrelated" blocker is ignored: the verified attribution reaches the prompt and the report.
    assert.deepEqual(prompts, [["[introduced] check-02 exited with code 1"]]);
    assert.match(
      state.report.body,
      /^- check-02 fails on 3333333 and passes on the starting commit, so this run broke it\.$/m,
    );
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "check-02", attribution: "introduced" },
    ]);
  });
});

test("a correction carries the images its task was given", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const images = {
      directory: "/x",
      images: [{ path: "/x/image-1.png", alt: "Home", place: "line 1" }],
      failures: [],
    };
    const { images: seen } = await correctionRun({
      from: { ...task, input: { ...task.input, images } },
      checks: {
        [startingCommit]: passed,
        [implemented]: failing("check-02 exited with code 1"),
        [corrected]: passed,
      },
    })(stateDirectory);
    assert.deepEqual(seen.correction, images);
    assert.deepEqual(seen.review, images);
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
    assertReport(state);
    assertCheckAttempt(state);

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 0);
    assert.equal(calls.includes("correction"), false);
    assert.equal(calls.includes("review"), false);
    assert.deepEqual(state.checkAttempts[0].attribution, [
      { check: "check-03", attribution: "pre-existing" },
    ]);
    assert.match(
      state.report.body,
      /^- check-03 fails on 3333333 and already failed on the starting commit, so it was not corrected\.$/m,
    );
    assert.match(state.report.body, /Main is already red/);
    assert.match(state.report.body, /check-03/);
    assert.match(state.report.body, new RegExp(startingCommit));
    assert.match(
      state.report.body,
      /No changes were published\. Fix main, then re-run\./,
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
    assertReport(state);
    assertCheckAttempt(state);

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
      /^- check-01 fails on 3333333\. Whether this run broke it is unknown: the re-run on the starting commit 1111111 failed to complete \(baseline worktree failed\)$/m,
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
    assertReport(state);
    assertCheckAttempt(state);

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
      /^- check-02 fails on 3333333\. Whether this run broke it is unknown: setup failed on 1111111 \(`npm ci` exited 1\), so no check ran on the starting commit$/m,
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
    assertReport(state);
    assertCheckAttempt(state);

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
      /^- check-01 fails on 1111111\. Whether this run broke it is unknown: the head is the starting commit 1111111, so there is no baseline to compare with$/m,
    );
    assert.doesNotMatch(state.report.body, /Main is already red/);
  });
});

test("a baseline runner that returns a question is refused as malformed, and the run ends failed", async () => {
  await inTemporaryState(async (stateDirectory) => {
    await assert.rejects(
      correctionRun({
        checks: {
          [startingCommit]: { result: "question", questions: ["Which?"] },
          [implemented]: failing("check-01 exited with code 1"),
        },
      })(stateDirectory),
      { message: "Unsupported checks result: question" },
    );
    const saved = fields(
      JSON.parse(
        await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
      ),
      "the saved run",
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.error, "Unsupported checks result: question");
    assert.equal(saved.reasonKind, undefined);
  });
});

test("introduced failures are corrected first, then remaining pre-existing failures end checks-failed", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state, calls, prompts } = await correctionRun({
      checks: {
        [startingCommit]: failing("check-03 exited with code 1"),
        [implemented]: failing(
          "check-01 exited with code 1",
          "check-03 exited with code 1",
        ),
        [corrected]: failing("check-03 exited with code 1"),
      },
    })(stateDirectory);
    assertReport(state);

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
            ? { detected: true, evidence, hookChanges: [] }
            : { detected: false, evidence: [], hookChanges: [] };
        },
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 1);
    assert.deepEqual(prompts, [[`[hook gate] ${evidence[0]}`]]);
    assert.deepEqual(calls, [
      "implementation",
      "checks@3",
      "correction",
      "checks@4",
      "review",
    ]);
    assert.deepEqual(state.hookBypass, {
      detected: false,
      evidence: [],
      hookChanges: [],
    });
  });
});
