// The ended-run report of a checks-failed run: each failing check's attribution, and the red-main paragraph only when
// every failure is pre-existing on the starting commit.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";

const START = "1".repeat(40);
const HEAD = "3".repeat(40);

/** A failing check and where it came from, as the run recorded it. */
interface Attribution {
  check: string;
  attribution: string;
  reason?: string;
  evidence?: { commit: string };
}

/** The saved checks-failed run `checksState` builds; a test adds a publication. */
interface ChecksRun {
  taskId: string;
  status: string;
  startingCommit: string;
  currentHead: string;
  checkAttempts: {
    attempt?: number;
    head: string;
    result: string;
    attribution: Attribution[];
  }[];
  baselineChecks: { commit: string; findings?: string[] };
  history: unknown[];
  publication?: { branch: string };
}

// A checks-failed run whose last attempt attributes each failing check as given.
function checksState(
  attribution: Attribution[],
  baselineChecks: ChecksRun["baselineChecks"] = { commit: START }
): ChecksRun {
  return {
    taskId: "red-task",
    status: "checks-failed",
    startingCommit: START,
    currentHead: HEAD,
    checkAttempts: [{ head: HEAD, result: "failed", attribution }],
    baselineChecks,
    history: [],
  };
}
const pre = (check: string): Attribution => ({
  check,
  attribution: "pre-existing",
});

test("mixed pre-existing and new failures are not reported as main already red", () => {
  const body = buildRunReport(
    checksState([
      pre("lint"),
      { check: "test", attribution: "new" },
    ]) as RunReportState
  );
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(body, /- Failing check lint: pre-existing at commit 3{40}/);
  assert.match(body, /- Failing check test: new at commit 3{40}/);
});

test("pre-existing and unknown failures are not reported as main already red", () => {
  const unknown: Attribution = {
    check: "test",
    attribution: "unknown",
    reason: "no-baseline",
    evidence: { commit: START },
  };
  const body = buildRunReport(
    checksState([pre("lint"), unknown]) as RunReportState
  );
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(body, /- Failing check lint: pre-existing at commit 3{40}/);
  assert.match(body, /- Failing check test: unknown at commit 3{40}/);
});

test("all pre-existing failures report main already red with unique check names and the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint"), pre("lint"), pre("test")]) as RunReportState
  );
  assert.ok(
    body.includes(
      `Main is already red: lint, test fails on the starting commit ${START}, so these failures are not caused by this run.`
    )
  );
  assert.match(
    body,
    /Failing on the starting commit:\n- lint\n- lint\n- test\n/
  );
  assert.match(body, /No changes were published\. Fix main, then re-run\./);
});

test("baseline findings, when recorded, name the failures on the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint")], {
      commit: START,
      findings: ["lint: rule x"],
    }) as RunReportState
  );
  assert.match(body, /Failing on the starting commit:\n- lint: rule x\n/);
  assert.doesNotMatch(body, /\n- lint\n/);
});

test("a published run on a red main is told only to fix main", () => {
  const state = checksState([pre("lint")]);
  state.publication = { branch: "factory/red-task" };
  const body = buildRunReport(state as RunReportState);
  assert.match(body, /^Fix main, then re-run\.$/m);
  assert.doesNotMatch(body, /No changes were published/);
});
