import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CHECKS_FAILED_KIND_BASIS } from "./checks-failed-kind.ts";
import { buildRunReport } from "./report.ts";
import { invalidResultState } from "./report-fixtures.ts";
import { REQUEST_NEXT_ACTION } from "./request-refusal.ts";
import {
  exitCodeOf,
  FAULT_KIND_LIST,
  readRunOutcome,
  REASON_KIND_LIST,
  STOP_CATEGORIES,
  stopCategoryOf,
} from "./run-outcome-read.ts";
import { EXPLORE_OUTCOMES, EXPLORE_TERMINATIONS } from "./run-record.ts";
import { END_STATUSES } from "./saved-status-fixture.ts";
import { WORKFLOW_FILES_NEED_HUMAN } from "./workflow-files-need-human.ts";

// A saved run with the facts the ended-run report reads, enough to build one.
const BASE_RUN = {
  taskId: "task-1",
  startingCommit: "a".repeat(40),
  currentHead: "b".repeat(40),
  executionConfig: { modelSelection: { provider: "claude", model: "opus" } },
  history: [{ phase: "implementation", status: "completed" }],
  implementationReport: { summary: "Did it." },
  checkAttempts: [{ attempt: 1, head: "b".repeat(40), result: "passed" }],
  publication: {
    branch: "factory/task-1",
    pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
  },
};

const COLUMNS = [
  "end",
  "exit",
  "job",
  "stop",
  "labels",
  "pullRequest",
  "retried",
  "action",
] as const;

type Row = Record<(typeof COLUMNS)[number], string>;

// The rows of the table in docs/coordinator/run-ends.md, keyed by the first cell's code span.
function readRows(): Map<string, Row> {
  const doc = readFileSync(
    new URL("../docs/coordinator/run-ends.md", import.meta.url),
    "utf8",
  );
  const table = doc.split("\n## The table\n")[1]!.split("\n## ")[0]!;
  const rows = new Map<string, Row>();
  for (const line of table.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cells = line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    assert.equal(cells.length, COLUMNS.length, line);
    const row = Object.fromEntries(
      COLUMNS.map((name, index) => [name, cells[index]!]),
    ) as Row;
    const key = /^`([^`]+)`$/u.exec(row.end)?.[1];
    assert.ok(key, `first cell is one code span: ${line}`);
    assert.ok(!rows.has(key), `one row per end: ${key}`);
    rows.set(key, row);
  }
  return rows;
}

// Every key the code allows, with what the code says about it.
function expectedKeys() {
  const keys: string[] = [];
  keys.push("human-review", "human-review/unreadable-review");
  for (const kind of REASON_KIND_LIST) keys.push(`needs-human/${kind}`);
  for (const kind of Object.keys(CHECKS_FAILED_KIND_BASIS))
    keys.push(`checks-failed/${kind}`);
  keys.push("failed", "failed/timeout", "failed/infra-auth");
  keys.push(`failed/${WORKFLOW_FILES_NEED_HUMAN}`);
  for (const kind of FAULT_KIND_LIST) keys.push(`failed/${kind}`);
  for (const status of END_STATUSES)
    if (status === "triage" || status === "readiness-complete")
      keys.push(status);
  for (const code of Object.keys(REQUEST_NEXT_ACTION))
    keys.push(`refused/${code}`);
  const review = readFileSync(
    new URL("review-request.ts", import.meta.url),
    "utf8",
  );
  for (const [, code] of review.matchAll(/new ReviewRefusal\(\s*"([^"]+)"/gu))
    keys.push(`refused/${code}`);
  for (const outcome of EXPLORE_OUTCOMES)
    keys.push(`explore/${outcome}/normal`);
  for (const termination of EXPLORE_TERMINATIONS)
    if (termination !== "normal") keys.push(`explore/none/${termination}`);
  return [...new Set(keys)];
}

// The saved record a row's key stands for, for the ends that have one.
function savedRecordOf(key: string): Record<string, unknown> | undefined {
  const [status, kind] = key.split("/");
  if (key === "human-review/unreadable-review")
    return { status: "human-review", unreadableReview: true };
  if (status === "refused" || status === "explore") return undefined;
  if (status === "failed" && kind === WORKFLOW_FILES_NEED_HUMAN)
    return { status, failedStage: WORKFLOW_FILES_NEED_HUMAN };
  if (status === "failed" && (kind === "timeout" || kind === "infra-auth"))
    return { status, stopCode: kind };
  return kind === undefined ? { status } : { status, reasonKind: kind };
}

test("the run-ends table has a row for every end the code allows, and no other", () => {
  assert.deepEqual(
    [...readRows().keys()].toSorted(),
    expectedKeys().toSorted(),
  );
});

test("each row's exit code, job conclusion, stop category and Your action match the code", () => {
  for (const [key, row] of readRows()) {
    const exit = Number(row.exit);
    assert.equal(
      row.job,
      exit === 0 ? "`success`" : "`failure`",
      `${key}: the job conclusion follows the exit code`,
    );
    assert.match(
      row.stop,
      new RegExp(`^\`(${STOP_CATEGORIES.join("|")})\`$`, "u"),
      key,
    );
    for (const column of COLUMNS)
      assert.notEqual(row[column], "", `${key}: ${column} is filled`);
    const record = savedRecordOf(key);
    if (record === undefined) continue;
    const outcome = readRunOutcome(record);
    assert.equal(exitCodeOf(outcome), exit, `${key}: exit code`);
    assert.equal(
      `\`${stopCategoryOf(outcome)}\``,
      row.stop,
      `${key}: stop category`,
    );
    if (key === "triage" || key === "readiness-complete") continue;
    const report = buildRunReport(
      {
        ...(key.startsWith("failed/invalid-") ||
        key === "human-review/unreadable-review"
          ? invalidResultState({ published: true })
          : BASE_RUN),
        ...record,
        hookBypass:
          key === "needs-human/correction-exhausted"
            ? { detected: true, evidence: ["hook bypassed"], hookChanges: [] }
            : null,
        publication: { pullRequest: { url: "https://example.test/pr/1" } },
      } as never,
      {},
    );
    const action = String(report)
      .split("\n")
      .find((line) => line.startsWith("**Your action:**"));
    assert.equal(
      action,
      `**Your action:** ${row.action}`,
      `${key}: Your action line`,
    );
  }
});

test("each refusal row's Your action is the refusal comment's next action", () => {
  for (const [code, next] of Object.entries(REQUEST_NEXT_ACTION))
    assert.equal(readRows().get(`refused/${code}`)!.action, next, code);
});

test("every stop category and every End status appears in the table", () => {
  const rows = [...readRows().values()];
  for (const category of STOP_CATEGORIES)
    assert.ok(
      rows.some((row) => row.stop === `\`${category}\``),
      category,
    );
});
