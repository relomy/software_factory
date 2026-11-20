import assert from "node:assert/strict";
import test from "node:test";
import { retryReportLines } from "./retry-text.mjs";
import { buildRunReport } from "./report.mjs";

const state = {
  taskId: "task",
  status: "needs-human",
  reasonKind: "question",
  retryOf: {
    runId: "11111111-1111-4111-8111-111111111111",
    status: "needs-human",
    reasonKind: "question",
    archivePath: "/secret/archive/path",
  },
  events: [
    { type: "retry", basis: "question" },
    {
      type: "diagnostics-linked",
      runId: "22222222-2222-4222-8222-222222222222",
    },
  ],
  diagnosticsRunIds: ["22222222-2222-4222-8222-222222222222"],
  runNumber: 2,
  startingCommit: "abc123",
  stateDirectory: "/secret/state",
  implementationReport: {},
};

test("retry report lines name the prior run and avoid private paths and model text", () => {
  const lines = retryReportLines(state);
  assert.match(lines[0], /Retry of run 11111111-1111-4111-8111-111111111111/);
  assert.match(lines.join("\n"), /Run 2 of 3/);
  assert.doesNotMatch(lines.join("\n"), /\/secret|archive\/|stateDirectory/);
  assert.deepEqual(retryReportLines({}), []);
});

test("retry lines lead the report without including archived model text", () => {
  const body = buildRunReport(state);
  assert.ok(body.indexOf("Retry of run") < body.indexOf("## Factory run"));
  assert.doesNotMatch(body, /\/secret|archive\/path/);
});
