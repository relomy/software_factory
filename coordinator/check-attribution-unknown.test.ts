// Setup failures, and the reason and evidence an `unknown` attribution carries.
import assert from "node:assert/strict";
import test from "node:test";
import {
  base,
  failed,
  fakeRunner,
  head,
  runChecksAndAttribute,
  setupFailed,
  setupFinding,
  unknownFailure,
} from "./check-attribution-fixture.ts";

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
