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
    archivePath: "/DISTINCTIVE_ARCHIVE_PATH/previous.json",
    implementationReport: {
      question: "DISTINCTIVE_OLD_QUESTION",
      summary: "DISTINCTIVE_OLD_SUMMARY",
      blocker: "DISTINCTIVE_OLD_BLOCKER",
    },
  },
  events: [
    {
      type: "retry",
      basis: "question",
      previousImplementationEdited: true,
    },
    {
      type: "diagnostics-linked",
      runId: "22222222-2222-4222-8222-222222222222",
    },
  ],
  diagnosticsRunIds: ["22222222-2222-4222-8222-222222222222"],
  runNumber: 2,
  startingCommit: "a".repeat(40),
  stateDirectory: "/DISTINCTIVE_STATE_DIRECTORY",
  implementationReport: {},
};

test("retry report lines name the prior run and avoid private paths and model text", () => {
  const lines = retryReportLines(state);
  assert.match(lines[0], /Retry of run 11111111-1111-4111-8111-111111111111/);
  assert.match(lines.join("\n"), /Run 2 of 3/);
  assert.match(lines.join("\n"), /Its edits were not carried over/);
  assert.doesNotMatch(
    lines.join("\n"),
    /DISTINCTIVE_ARCHIVE_PATH|archive\/|DISTINCTIVE_STATE_DIRECTORY|DISTINCTIVE_OLD_(QUESTION|SUMMARY|BLOCKER)/
  );
  assert.deepEqual(retryReportLines({}), []);
});

test("retry report substitutes closed placeholders for invalid saved facts", () => {
  const invalid = "/DISTINCTIVE_PRIVATE_PATH";
  const lines = retryReportLines({
    ...state,
    retryOf: { runId: invalid, status: invalid, reasonKind: invalid },
    startingCommit: invalid,
    runNumber: invalid,
    events: [{ type: "retry", previousImplementationEdited: invalid }],
  }).join("\n");
  assert.match(lines, /Retry of run unknown \(ended unknown\/unknown\)/);
  assert.doesNotMatch(lines, /DISTINCTIVE_PRIVATE_PATH|Its edits/);
});

test("retry lines lead the report without including archived model text", () => {
  const body = buildRunReport(state);
  assert.match(body, /Retry of run/);
  assert.match(body, /Run 2 of 3/);
  assert.ok(body.indexOf("Retry of run") < body.indexOf("## Factory run"));
  assert.doesNotMatch(
    body,
    /DISTINCTIVE_ARCHIVE_PATH|DISTINCTIVE_STATE_DIRECTORY|DISTINCTIVE_OLD_(QUESTION|SUMMARY|BLOCKER)/
  );
});
