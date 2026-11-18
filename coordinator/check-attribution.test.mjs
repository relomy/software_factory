import assert from "node:assert/strict";
import test from "node:test";
import {
  correctionRequest,
  runChecksAndAttribute,
} from "./check-attribution.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);

// A fake runner adapter: outcomes keyed by commit, recording every call (the seam the engine crosses).
function fakeRunner(outcomes) {
  const calls = [];
  const run = (kind) => async (commit) => {
    calls.push({ kind, commit });
    const outcome = outcomes[commit];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { runner: { head: run("head"), baseline: run("baseline") }, calls };
}

const failed = (...findings) => ({ result: "failed", findings });

test("a passing head is never re-run on the starting commit", async () => {
  const { runner, calls } = fakeRunner({ [head]: { result: "passed" } });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.equal(checks.result, "passed");
  assert.deepEqual(checks.failures, []);
  assert.deepEqual(calls, [{ kind: "head", commit: head }]);
});

test("a check that passes on the starting commit and fails at head is introduced", async () => {
  const { runner, calls } = fakeRunner({
    [head]: failed("check-02 exited with code 1\nAssertionError"),
    [base]: { result: "passed" },
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.equal(checks.result, "failed");
  assert.deepEqual(checks.failures, [
    {
      check: "check-02",
      finding: "check-02 exited with code 1\nAssertionError",
      attribution: "introduced",
    },
  ]);
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["head", "baseline"]
  );
  assert.equal(calls[1].commit, base);
});

test("a check that fails identically on the starting commit is pre-existing", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-03 exited with code 1"),
    [base]: failed("check-03 exited with code 1"),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map((failure) => failure.attribution),
    ["pre-existing"]
  );
});

test("mixed failures are labelled per check, with one baseline run", async () => {
  const { runner, calls } = fakeRunner({
    [head]: failed(
      "check-02 exited with code 1",
      "check-03 exited with code 1"
    ),
    [base]: failed("check-03 exited with code 2"),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map(({ check, attribution }) => [check, attribution]),
    [
      ["check-02", "introduced"],
      ["check-03", "pre-existing"],
    ]
  );
  assert.equal(calls.filter((call) => call.kind === "baseline").length, 1);
});

test("a baseline run that cannot complete labels every failure unknown", async () => {
  for (const baseline of [
    new Error("worktree creation failed"),
    { result: "question", questions: ["?"] },
  ]) {
    const { runner } = fakeRunner({
      [head]: failed("check-01 exited with code 1"),
      [base]: baseline,
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const checks = await runChecksAndAttribute(
      { head, baseCommit: base },
      { runner }
    );
    assert.deepEqual(
      checks.failures.map((failure) => failure.attribution),
      ["unknown"]
    );
  }
});

test("a head that is the starting commit has no baseline, so failures are unknown", async () => {
  const { runner, calls } = fakeRunner({
    [base]: failed("check-01 exited with code 1"),
  });
  const checks = await runChecksAndAttribute(
    { head: base, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map((failure) => failure.attribution),
    ["unknown"]
  );
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["head"]
  );
});

test("a question from the head run passes through without a baseline run", async () => {
  const { runner, calls } = fakeRunner({
    [head]: { result: "question", questions: ["which one?"] },
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.equal(checks.result, "question");
  assert.deepEqual(checks.questions, ["which one?"]);
  assert.equal(calls.length, 1);
});

test("the correction request is made by introduced failures and carries every label as context", () => {
  const request = correctionRequest({
    checks: {
      result: "failed",
      failures: [
        {
          check: "check-01",
          finding: "check-01 failed",
          attribution: "introduced",
        },
        {
          check: "check-02",
          finding: "check-02 failed",
          attribution: "pre-existing",
        },
        {
          check: "check-03",
          finding: "check-03 failed",
          attribution: "unknown",
        },
      ],
    },
  });
  assert.deepEqual(request.findings, [
    "[introduced] check-01 failed",
    "[pre-existing] check-02 failed",
    "[unknown] check-03 failed",
  ]);
});

test("there is no correction request when no failure is introduced and the hook gate is clean", () => {
  const checks = {
    result: "failed",
    failures: [
      {
        check: "check-02",
        finding: "check-02 failed",
        attribution: "pre-existing",
      },
    ],
  };
  assert.equal(correctionRequest({ checks }), null);
  assert.equal(
    correctionRequest({
      checks,
      hookBypass: { detected: false, evidence: [] },
    }),
    null
  );
  const unknown = {
    result: "failed",
    failures: [
      { check: "check-03", finding: "check-03 failed", attribution: "unknown" },
    ],
  };
  assert.equal(correctionRequest({ checks: unknown }), null);
});

test("a detected hook bypass requests correction even when checks passed", () => {
  const request = correctionRequest({
    checks: { result: "passed", failures: [] },
    hookBypass: { detected: true, evidence: ["3333: commit-msg rejects"] },
  });
  assert.deepEqual(request.findings, ["[hook gate] 3333: commit-msg rejects"]);
});

const setupFinding = (code, command = "npm ci") =>
  `setup exited with code ${code}: ${command}\nboom`;

// A failed checks result for a setup that did not succeed: the finding text is the runner's business; what
// attribution reads is the structured `setupFailure` beside it.
const setupFailed = (setupFailure) => ({
  result: "failed",
  findings: ["setup failed (text not parsed)"],
  setupFailure: { timedOut: false, output: "", ...setupFailure },
});

test("a setup failure at head only is an introduced `setup` failure", async () => {
  const { runner } = fakeRunner({
    [head]: failed(setupFinding(1)),
    [base]: { result: "passed" },
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(checks.failures, [
    {
      check: "setup",
      finding: setupFinding(1),
      attribution: "introduced",
    },
  ]);
});

test("a setup failure on the starting commit too is pre-existing, whatever its exit code", async () => {
  const { runner } = fakeRunner({
    [head]: failed(setupFinding(1)),
    [base]: failed(setupFinding(127)),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map(({ check, attribution }) => [check, attribution]),
    [["setup", "pre-existing"]]
  );
});

test("a baseline that errors leaves a setup failure unknown", async () => {
  const { runner } = fakeRunner({
    [head]: failed(setupFinding(1)),
    [base]: new Error("baseline worktree failed"),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map(({ attribution }) => attribution),
    ["unknown"]
  );
});

test("a check failing at head is unknown when setup failed on the starting commit, because no check ran there", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-01 exited with code 1"),
    [base]: setupFailed({ command: "npm ci", exitCode: 1 }),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(
    checks.failures.map(({ check, attribution }) => [check, attribution]),
    [["check-01", "unknown"]]
  );
});

const unknownFailure = (checks) => {
  assert.equal(checks.failures.length, 1);
  const { attribution, reason, evidence } = checks.failures[0];
  assert.equal(attribution, "unknown");
  return { reason, evidence };
};

test("an unknown failure says the baseline re-run threw, with the error", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-01 exited with code 1"),
    [base]: new Error("worktree creation failed"),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(unknownFailure(checks), {
    reason: "baseline-error",
    evidence: { commit: base, message: "worktree creation failed" },
  });
});

test("an unknown failure says the baseline re-run asked a question", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-01 exited with code 1"),
    [base]: { result: "question", questions: ["?"] },
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(unknownFailure(checks), {
    reason: "baseline-question",
    evidence: { commit: base },
  });
});

test("an unknown failure says there is no baseline when the head is the starting commit", async () => {
  const { runner } = fakeRunner({
    [base]: failed("check-01 exited with code 1"),
  });
  const checks = await runChecksAndAttribute(
    { head: base, baseCommit: base },
    { runner }
  );
  assert.deepEqual(unknownFailure(checks), {
    reason: "no-baseline",
    evidence: { commit: base },
  });
});

test("an unknown failure names the setup command and exit code that failed on the starting commit", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-02 exited with code 1"),
    [base]: setupFailed({ command: "npm run build", exitCode: 1 }),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(unknownFailure(checks), {
    reason: "baseline-setup-failed",
    evidence: { commit: base, command: "npm run build", exitCode: 1 },
  });
});

test("an unknown failure after a baseline setup timeout names the command and the limit", async () => {
  const { runner } = fakeRunner({
    [head]: failed("check-02 exited with code 1"),
    [base]: setupFailed({
      command: "npm ci",
      exitCode: null,
      timedOut: true,
      timeoutMs: 300000,
    }),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  assert.deepEqual(unknownFailure(checks), {
    reason: "baseline-setup-failed",
    evidence: { commit: base, command: "npm ci", timedOutAfterMs: 300000 },
  });
});

test("introduced and pre-existing failures carry no reason", async () => {
  const { runner } = fakeRunner({
    [head]: failed(
      "check-02 exited with code 1",
      "check-03 exited with code 1"
    ),
    [base]: failed("check-03 exited with code 1"),
  });
  const checks = await runChecksAndAttribute(
    { head, baseCommit: base },
    { runner }
  );
  for (const failure of checks.failures)
    assert.deepEqual(Object.keys(failure), ["check", "finding", "attribution"]);
});
