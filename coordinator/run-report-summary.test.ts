// The summary section of the run report when the run gave no summary: the wording says the result report was unusable
// only for a needs-human end on an invalid result. Pure `appendRunReportSummary` calls.
import assert from "node:assert/strict";
import test from "node:test";
import { appendRunReportSummary } from "./run-report-summary.ts";

const unusable =
  "No summary is available: the model's result report was unusable.";
const none = "No summary was provided by the run.";

function summary(state: Parameters<typeof appendRunReportSummary>[2]) {
  const lines: string[] = [];
  appendRunReportSummary(lines, {}, state);
  return lines.at(-1);
}

test("a failed end on an invalid result says its result report was unusable", () => {
  assert.equal(
    summary({ status: "failed", reasonKind: "invalid-result" }),
    unusable,
  );
});

test("a needs-human end saved with an invalid result before faults ended failed says the same", () => {
  assert.equal(
    summary({ status: "needs-human", reasonKind: "invalid-result" }),
    unusable,
  );
});

test("a needs-human end on another reason kind, or one without a kind, says no summary was provided", () => {
  assert.equal(
    summary({ status: "needs-human", reasonKind: "question" }),
    none,
  );
  assert.equal(summary({ status: "needs-human" }), none);
});

test("the summary lists each pull request body repair as a warning, and no warning without one", () => {
  const lines: string[] = [];
  appendRunReportSummary(lines, {}, { status: "human-review" });
  assert.doesNotMatch(lines.join("\n"), /Warnings:/u);
  const warning = `Repaired the pull request body's issue reference: "Refs #986, #972" became "Refs #986. Refs #972".`;
  appendRunReportSummary(
    lines,
    {},
    { status: "human-review", prBodyRepairs: [warning] },
  );
  assert.deepEqual(lines.slice(-3), ["", "Warnings:", `- ${warning}`]);
});

test("the summary needs the end's status to read an invalid result", () => {
  // @ts-expect-error TS2741: a state without its status, on purpose
  assert.equal(summary({ reasonKind: "invalid-result" }), none);
});

test("the summary warns when the pull request title was not checked", () => {
  const lines: string[] = [];
  appendRunReportSummary(
    lines,
    {},
    { status: "human-review", titleCheck: "not-checked" },
  );
  assert.match(lines.join("\n"), /Warnings:\n- .*title.*not checked/iu);
  const passed: string[] = [];
  appendRunReportSummary(
    passed,
    {},
    { status: "human-review", titleCheck: "passed" },
  );
  assert.doesNotMatch(passed.join("\n"), /not checked/iu);
  const older: string[] = [];
  appendRunReportSummary(older, {}, { status: "human-review" });
  assert.doesNotMatch(older.join("\n"), /not checked/iu);
});
