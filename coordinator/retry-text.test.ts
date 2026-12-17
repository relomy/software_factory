import assert from "node:assert/strict";
import test from "node:test";
import { retryReportLines } from "./retry-text.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";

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
  assert.match(lines[0]!, /Retry of run 11111111-1111-4111-8111-111111111111/);
  assert.match(lines.join("\n"), /Run 2 of 3/);
  assert.match(lines.join("\n"), /Its edits were not carried over/);
  assert.doesNotMatch(
    lines.join("\n"),
    /DISTINCTIVE_ARCHIVE_PATH|archive\/|DISTINCTIVE_STATE_DIRECTORY|DISTINCTIVE_OLD_(QUESTION|SUMMARY|BLOCKER)/,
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

test("a retry of a checks-failed run names its basis; another status names only a reason it knows", () => {
  const line = (
    retryOf: Readonly<{ status: unknown; reasonKind: string | null }>,
    basis?: string,
  ) =>
    retryReportLines({
      ...state,
      // A saved record is unvalidated JSON, so its status may not be a string.
      retryOf: {
        runId: state.retryOf.runId,
        status: retryOf.status as string,
        reasonKind: retryOf.reasonKind,
      },
      events: [{ type: "retry", basis }],
    })[0];
  const ended = (named: string) =>
    `Retry of run ${state.retryOf.runId} (ended ${named})`;
  for (const [retryOf, basis, named] of [
    [
      { status: "checks-failed", reasonKind: null },
      "setup",
      "checks-failed/setup",
    ],
    [
      { status: "checks-failed", reasonKind: "pre-existing" },
      "unknown",
      "checks-failed/unknown",
    ],
    [
      { status: "needs-human", reasonKind: "blocked" },
      "pre-existing",
      "needs-human/blocked",
    ],
    [
      { status: "needs-human", reasonKind: "correction-exhausted" },
      "question",
      "needs-human/unknown",
    ],
    [
      { status: "failed", reasonKind: "question" },
      "question",
      "failed/unknown",
    ],
    [{ status: "failed", reasonKind: null }, "failed", "failed/failed"],
    [
      { status: "checks-failed", reasonKind: "correction-budget-spent" },
      "correction-budget-spent",
      "checks-failed/correction-budget-spent",
    ],
    [
      { status: "checks-failed", reasonKind: "unknown-failures" },
      "unknown-failures",
      "checks-failed/unknown-failures",
    ],
    [
      { status: "failed", reasonKind: "invalid-result" },
      "failed",
      "failed/failed",
    ],
    [
      { status: "needs-human", reasonKind: "invalid-result" },
      "failed",
      "needs-human/invalid-result",
    ],
    [
      { status: "constructor", reasonKind: "question" },
      "question",
      "unknown/unknown",
    ],
    [{ status: 2, reasonKind: "question" }, "question", "unknown/unknown"],
  ] as const)
    assert.equal(line(retryOf, basis), ended(named), named);
});

test("retry lines lead the report without including archived model text", () => {
  const body = buildRunReport(state as RunReportState);
  assert.match(body, /Retry of run/);
  assert.match(body, /Run 2 of 3/);
  assert.ok(body.indexOf("Retry of run") < body.indexOf("## Factory run"));
  assert.doesNotMatch(
    body,
    /DISTINCTIVE_ARCHIVE_PATH|DISTINCTIVE_STATE_DIRECTORY|DISTINCTIVE_OLD_(QUESTION|SUMMARY|BLOCKER)/,
  );
});
