// A check that hits the per-check limit ends the run `failed`; both outputs name the check and the limit.
import assert from "node:assert/strict";
import test from "node:test";
import { describeEndedRun as describeEndedRunInferred } from "./cli-output.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { HEAD } from "./report-fixtures.ts";

const describeEndedRun = describeEndedRunInferred as (input: {
  state: unknown;
  stateDirectory: string;
}) => ReturnType<typeof describeEndedRunInferred> & {
  checkTimeout: { check: string; message: string } | null;
};

const reason = "Deterministic check exceeded its 5-minute limit";

function timedOutState() {
  return {
    taskId: "timeout-task",
    status: "failed",
    failedPhase: "checks",
    error: reason,
    history: [{ phase: "checks", status: "failed", error: reason }],
    checkAttempts: [
      {
        attempt: 1,
        head: HEAD,
        result: "error",
        error: reason,
        diagnostic: {
          result: "error",
          check: "check-02",
          reason,
          timedOut: true,
        },
      },
    ],
  };
}

test("the report names the timed-out check and its limit", () => {
  const body = buildRunReport(timedOutState() as RunReportState);
  assert.match(body, /check-02 hit the 5-minute limit/);
  assert.match(body, /later checks were skipped/);
});

test("the terminal JSON names the timed-out check and its limit", () => {
  const summary = describeEndedRun({
    state: timedOutState(),
    stateDirectory: "/state",
  });
  assert.equal(summary.status, "failed");
  assert.equal(summary.checkTimeout?.check, "check-02");
  assert.match(
    summary.checkTimeout!.message,
    /check-02 hit the 5-minute limit/
  );
});

test("an errored check that did not time out reports no timeout", () => {
  const state = timedOutState();
  delete (state.checkAttempts[0]!.diagnostic as { timedOut?: boolean })
    .timedOut;
  assert.equal(
    describeEndedRun({ state, stateDirectory: "/state" }).checkTimeout,
    null
  );
  assert.doesNotMatch(
    buildRunReport(state as RunReportState),
    /hit the 5-minute limit/
  );
});
