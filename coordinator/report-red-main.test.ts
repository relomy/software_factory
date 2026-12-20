// The ended-run report of a checks-failed run: each failing check's attribution, and the red-main paragraph only when
// every failure is pre-existing on the starting commit.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import type {
  BaselineChecks,
  CheckAttribution,
  ChecksFailedRun,
} from "./report-fixtures.ts";

const START = "1".repeat(40);
const HEAD = "3".repeat(40);

// A checks-failed run whose last attempt attributes each failing check as given.
function checksState(
  attribution: CheckAttribution[],
  baselineChecks: BaselineChecks = { commit: START },
): ChecksFailedRun {
  return {
    taskId: "red-task",
    status: "checks-failed",
    startingCommit: START,
    currentHead: HEAD,
    checkAttempts: [{ attempt: 1, head: HEAD, result: "failed", attribution }],
    baselineChecks,
    history: [],
  };
}
const pre = (check: string): CheckAttribution => ({
  check,
  attribution: "pre-existing",
});

test("mixed pre-existing and new failures are not reported as main already red", () => {
  const body = buildRunReport(
    checksState([
      pre("lint"),
      { check: "test", attribution: "new" },
    ]) as RunReportState,
  );
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(
    body,
    /- lint fails on 3333333 and already failed on the starting commit/,
  );
  assert.match(body, /- test fails on 3333333 \(new\)/);
});

test("pre-existing and unknown failures are not reported as main already red", () => {
  const unknown: CheckAttribution = {
    check: "test",
    attribution: "unknown",
    reason: "no-baseline",
    evidence: { commit: START },
  };
  const body = buildRunReport(
    checksState([pre("lint"), unknown]) as RunReportState,
  );
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(
    body,
    /- lint fails on 3333333 and already failed on the starting commit/,
  );
  assert.match(
    body,
    /- test fails on 3333333\. Whether this run broke it is unknown/,
  );
});

test("all pre-existing failures report main already red with unique check names and the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint"), pre("lint"), pre("test")]) as RunReportState,
  );
  assert.ok(
    body.includes(
      `Main is already red: lint, test fails on the starting commit ${START}, so these failures are not caused by this run.`,
    ),
  );
  assert.match(
    body,
    /Failing on the starting commit:\n- lint\n- lint\n- test\n/,
  );
  assert.match(body, /No changes were published\. Fix main, then re-run\./);
});

test("baseline findings, when recorded, name the failures on the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint")], {
      commit: START,
      findings: ["lint: rule x"],
    }) as RunReportState,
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
