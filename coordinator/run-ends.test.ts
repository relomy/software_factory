import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CHECKS_FAILED_KIND_BASIS } from "./checks-failed-kind.ts";
import { buildRunReport } from "./report.ts";
import { invalidResultState } from "./report-fixtures.ts";
import { REFUSAL_LABEL, REQUEST_NEXT_ACTION } from "./request-refusal.ts";
import { NEW_INPUT } from "./retry.ts";
import {
  REVIEW_REFUSAL_CODES,
  REVIEW_REFUSAL_EXIT_CODE,
} from "./review-request.ts";
import { isStopCode, STOP_CODE_LIST } from "./stop-code.ts";
import {
  exitCodeOf,
  FAULT_KIND_LIST,
  retryEligibilityOf,
  readRunOutcome,
  REASON_KIND_LIST,
  STOP_CATEGORIES,
  stopCategoryOf,
} from "./run-outcome-read.ts";
import type { EndStatus } from "./run-outcome-read.ts";
import {
  composeRunRecord,
  EXPLORE_OUTCOMES,
  EXPLORE_TERMINATIONS,
} from "./run-record.ts";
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

// The keys each End status has rows under. Typed over every End status, so a new status fails typecheck until it has
// its keys here.
const KEYS_OF_STATUS: Readonly<Record<EndStatus, () => string[]>> = {
  "human-review": () => ["human-review", "human-review/unreadable-review"],
  "needs-human": () => REASON_KIND_LIST.map((kind) => `needs-human/${kind}`),
  "checks-failed": () =>
    Object.keys(CHECKS_FAILED_KIND_BASIS).map(
      (kind) => `checks-failed/${kind}`,
    ),
  failed: () => [
    "failed",
    // A refusal is a `refused/` row, and `fault` is the plain `failed` row.
    ...STOP_CODE_LIST.filter(
      (code) => code !== "fault" && code !== "refusal",
    ).map((code) => `failed/${code}`),
    `failed/${WORKFLOW_FILES_NEED_HUMAN}`,
    ...FAULT_KIND_LIST.map((kind) => `failed/${kind}`),
  ],
  triage: () => ["triage"],
  "readiness-complete": () => ["readiness-complete"],
};

// Every key the code allows, with what the code says about it.
function expectedKeys() {
  const keys: string[] = [];
  for (const status of END_STATUSES) keys.push(...KEYS_OF_STATUS[status]());
  for (const code of Object.keys(REQUEST_NEXT_ACTION))
    keys.push(`refused/${code}`);
  for (const code of REVIEW_REFUSAL_CODES) keys.push(`refused/${code}`);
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
  if (status === "failed" && isStopCode(kind))
    return { status, stopCode: kind };
  return kind === undefined ? { status } : { status, reasonKind: kind };
}

// The Retried cell the code's retry eligibility gives, which the cell must start with.
function retriedOf(key: string, record: Record<string, unknown>): string {
  const eligibility = retryEligibilityOf(readRunOutcome(record));
  if (eligibility.retry === "from-check-facts")
    assert.fail(`${key}: the table has no saved record without a kind`);
  if (eligibility.retry === "refused")
    return key === "triage" || key === "readiness-complete"
      ? "never"
      : `never (refused: \`${eligibility.refusal}\`)`;
  const input = {
    none: "no new input needed",
    comment: "after a new issue comment",
    "comment-or-tip": "after a new issue comment or a moved `main` tip",
  }[NEW_INPUT[eligibility.basis]];
  return `on re-label, ${input}`;
}

// The Explore end a row's key stands for, as the saved record of that run.
function savedExploreOf(key: string): Record<string, unknown> {
  const [, outcome, termination] = key.split("/");
  return {
    kind: "explore",
    terminationReason: termination,
    stopCode: termination === "model-refused" ? "refusal" : undefined,
    investigationOutcome: outcome === "none" ? null : outcome,
  };
}

test("the run-ends table has a row for every end the code allows, and no other", () => {
  assert.deepEqual(
    [...readRows().keys()].toSorted(),
    expectedKeys().toSorted(),
  );
});

test("each row's exit code, job conclusion, stop category, Retried and Your action match the code", () => {
  for (const [key, row] of readRows()) {
    // A conditional Exit cell ("0 only when ...") has the Job cell say so too.
    const conditional = !/^\d+$/u.test(row.exit);
    if (conditional) {
      assert.ok(row.exit.startsWith("0 only when "), `${key}: Exit`);
      assert.equal(
        row.job,
        "`success` when the exit is 0, else `failure`",
        key,
      );
    } else {
      // An exit 3 that needs the owner is a green job with a warning (scripts/coordinator-command.ts).
      const needsOwner =
        Number(row.exit) === 3 && row.stop.startsWith("`human-question`");
      assert.equal(
        row.job,
        needsOwner
          ? "`success` with a warning"
          : Number(row.exit) === 0
            ? "`success`"
            : "`failure`",
        `${key}: the job conclusion follows the exit code and the stop category`,
      );
    }
    assert.match(
      row.stop,
      new RegExp(`^\`(${STOP_CATEGORIES.join("|")})\``, "u"),
      key,
    );
    for (const column of COLUMNS)
      assert.notEqual(row[column], "", `${key}: ${column} is filled`);
    const [status] = key.split("/");
    if (status === "explore") {
      const category = composeRunRecord(savedExploreOf(key)).stopCategory;
      assert.ok(
        row.stop.startsWith(`\`${category}\``),
        `${key}: stop category ${category}`,
      );
      continue;
    }
    if (status === "refused") {
      const refusal = readRunOutcome({ status: "failed", stopCode: "refusal" });
      const code = key.slice("refused/".length);
      const expectedExit = (REVIEW_REFUSAL_CODES as readonly string[]).includes(
        code,
      )
        ? REVIEW_REFUSAL_EXIT_CODE
        : exitCodeOf(refusal);
      assert.equal(Number(row.exit), expectedExit, `${key}: exit code`);
      assert.equal(row.stop, `\`${stopCategoryOf(refusal)}\``, `${key}: stop`);
      continue;
    }
    const record = savedRecordOf(key);
    if (record === undefined) continue;
    const outcome = readRunOutcome(record);
    assert.equal(exitCodeOf(outcome), Number(row.exit), `${key}: exit code`);
    assert.equal(
      `\`${stopCategoryOf(outcome)}\``,
      row.stop,
      `${key}: stop category`,
    );
    // Publication recovery, not a retry, governs this end: its row says so.
    if (key !== `failed/${WORKFLOW_FILES_NEED_HUMAN}`)
      assert.ok(
        row.retried.startsWith(retriedOf(key, record)),
        `${key}: Retried is "${retriedOf(key, record)}", not "${row.retried}"`,
      );
    if (key === "triage" || key === "readiness-complete") continue;
    const report = buildRunReport(
      {
        ...(key.startsWith("failed/invalid-") ||
        key === "human-review/unreadable-review"
          ? invalidResultState({ published: true })
          : BASE_RUN),
        ...record,
        questions: key === "needs-human/question" ? ["Which option?"] : [],
        blocker: key === "needs-human/blocked" ? "Missing input" : null,
        reviewCriteria:
          key === "needs-human/unresolved-findings"
            ? [{ criterion: "Preserves saved settings", evidence: "partial" }]
            : undefined,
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

test("each refusal row shows the label its code leaves", () => {
  for (const [code, label] of Object.entries(REFUSAL_LABEL)) {
    const cell = readRows().get(`refused/${code}`)!.labels;
    if (label === null) assert.match(cell, /^none/u, code);
    else assert.match(cell, /^\+`needs-attention` on the issue/u, code);
  }
});

test("every refusal code is classified, so none is missing from the label rule", () => {
  const codes = [...readRows().keys()]
    .filter((key) => key.startsWith("refused/"))
    .map((key) => key.slice("refused/".length));
  assert.deepEqual(codes.sort(), Object.keys(REFUSAL_LABEL).sort());
});

test("every stop category and every End status appears in the table", () => {
  const keys = [...readRows().keys()];
  const rows = [...readRows().values()];
  for (const category of STOP_CATEGORIES)
    assert.ok(
      rows.some((row) => row.stop.startsWith(`\`${category}\``)),
      category,
    );
  for (const status of END_STATUSES)
    assert.ok(
      keys.some((key) => key === status || key.startsWith(`${status}/`)),
      status,
    );
});

test("the failed ends prose gives a check timeout's own Your action", () => {
  const report = buildRunReport(
    {
      ...BASE_RUN,
      status: "failed",
      stopCode: "timeout",
      failedPhase: "checks",
      checkAttempts: [
        {
          result: "error",
          diagnostic: {
            result: "error",
            attempt: 1,
            check: "check-01",
            reason: "limit",
            timedOut: true,
            limitMs: 300_000,
            command: "npm test",
            skippedChecks: [],
          },
        },
      ],
    } as never,
    {},
  );
  const action = String(report)
    .split("\n")
    .find((line) => line.startsWith("**Your action:**"))!
    .slice("**Your action:** ".length);
  const doc = readFileSync(
    new URL("../docs/coordinator/run-ends.md", import.meta.url),
    "utf8",
  );
  assert.ok(doc.includes(`Your action \`${action}\``), action);
});
