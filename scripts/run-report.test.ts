import assert from "node:assert/strict";
import { test } from "node:test";
import { renderRunComment } from "../coordinator/run-comment.ts";
import type { RunRecord } from "../coordinator/run-record.ts";
import type {
  GateFix,
  NormalisedReviewGate,
} from "../coordinator/review-gate.ts";
import {
  DEFAULT_WEIGHTS,
  buildReport,
  fetchComments,
  parseArguments,
  renderReport,
  type ReportComment,
} from "./run-report.ts";

const block = (record: RunRecord) =>
  renderRunComment({
    marker: "<!-- m -->",
    lead: "Lead",
    sections: [],
    record,
  });

const tokens = (input: number, output = 0) => ({
  input,
  output,
  cacheRead: 100,
  cacheWrite: 10,
  peakContext: 0,
});

const record = (over: Partial<RunRecord>): RunRecord => ({
  schema: 2,
  operation: "implement",
  target: { repository: "o/r", number: 1 },
  runId: "run-1",
  taskId: "run-1",
  runNumber: 1,
  status: "ended",
  explore: null,
  stopCategory: "completed",
  review: "not-reviewed",
  pullRequest: 7,
  queuedSeconds: null,
  runSeconds: null,
  phases: [],
  startingRevision: null,
  modelRequested: null,
  modelResolved: "m",
  cost: { run: "not-reported", phases: [] },
  automaticRetries: [],
  workspace: null,
  ...over,
});

const comment = (
  body: string,
  createdAt = "2026-12-20T00:00:00Z",
): ReportComment => ({
  repository: "o/r",
  createdAt,
  body: `Report\n\n${body}`,
});

const gate = (fixes: GateFix[] | null): NormalisedReviewGate => ({
  findings: fixes ? fixes.length : null,
  fixed: fixes ? fixes.length : null,
  fixes,
  requiredUnresolved: 0,
  optionalDeclined: 0,
  inferredDeferred: 0,
  downgradedTested: 0,
  unnamedBarriers: 0,
  allInferred: false,
  testFileCheck: "read",
  auditMissing: 0,
  auditUnrecordedCommands: 0,
  auditUnchecked: 0,
  auditEmptyTables: 0,
  auditRefutedClaims: 0,
  auditUnresolvedDefects: 0,
  auditCouldNotRun: 0,
  auditRowsWithoutEvidence: 0,
  auditNoRedEvidence: 0,
  repairs: 0,
  held: false,
});

const implement = record({
  phases: [
    { name: "implementation", attempt: 1, seconds: 60 },
    { name: "review", attempt: 1, seconds: 30 },
    { name: "checks", attempt: 1, seconds: 10 },
  ],
  cost: {
    run: tokens(0),
    phases: [
      { name: "implementation", attempt: 1, tokens: tokens(1000, 100) },
      { name: "review", attempt: 1, tokens: tokens(500) },
      { name: "checks", attempt: 1, tokens: "not-reported" },
    ],
  },
  review: gate([
    { severity: "required", mistakeType: "unhandled-input" },
    { severity: null, mistakeType: null },
  ]),
});

const separate = record({
  operation: "review",
  runId: "run-2",
  phases: [{ name: "review", attempt: 1, seconds: 20 }],
  cost: {
    run: tokens(0),
    phases: [{ name: "review", attempt: 1, tokens: tokens(200) }],
  },
  review: gate([{ severity: "optional", mistakeType: "unhandled-input" }]),
});

const explore = record({
  operation: "explore",
  runId: "run-3",
  pullRequest: null,
  phases: [{ name: "exploration", attempt: 1, seconds: null }],
  cost: { run: "not-reported", phases: [] },
});

const build = (comments: ReportComment[]) =>
  buildReport(comments, { since: "2026-12-18", until: "2026-12-25" });

test("time and weighted tokens are summed per step, checks tokens are not applicable", () => {
  const report = build([comment(block(implement)), comment(block(separate))]);
  const byName = new Map(report.steps.map((step) => [step.name, step]));
  assert.equal(byName.get("Implementer")?.seconds, 60);
  assert.equal(byName.get("Review inside the run")?.seconds, 30);
  assert.equal(byName.get("Separate PR review")?.seconds, 20);
  assert.equal(byName.get("Checks")?.seconds, 10);
  const w = DEFAULT_WEIGHTS;
  assert.equal(
    byName.get("Implementer")?.tokens,
    1000 + 100 * w.output + 100 * w.cacheRead + 10 * w.cacheWrite,
  );
  assert.equal(byName.get("Checks")?.tokens, "not-applicable");
});

test("missing seconds and tokens are not recorded, never zero", () => {
  const report = build([comment(block(explore))]);
  const step = report.steps.find((entry) => entry.name === "Explore");
  assert.equal(step?.seconds, "not-recorded");
  assert.equal(step?.tokens, "not-recorded");
  assert.match(
    renderReport(report),
    /Explore +\| not recorded \| not recorded/u,
  );
});

test("an Explore record with seconds and tokens fills the Explore row, beside one that has neither", () => {
  const exploration = { name: "exploration", attempt: 1 };
  const measured = {
    ...explore,
    runId: "run-4",
    phases: [{ ...exploration, seconds: 90 }],
    cost: {
      run: tokens(1000, 100),
      phases: [{ ...exploration, tokens: tokens(1000, 100) }],
    },
  };
  const step = build([
    comment(block(measured)),
    comment(block(explore)),
  ]).steps.find((entry) => entry.name === "Explore");
  assert.deepEqual(step, {
    name: "Explore",
    seconds: 90,
    // 1000 input, 100 output at 5, 100 cache reads at 0.1 and 10 cache writes at 2.
    tokens: 1530,
    missingSeconds: 1,
    missingTokens: 1,
  });
});

test("fixes split by severity and mistake type, not-recorded kept apart", () => {
  const report = build([comment(block(implement)), comment(block(separate))]);
  const inRun = report.fixes["Review inside the run"];
  assert.equal(inRun.total, 2);
  assert.deepEqual(inRun.bySeverity, {
    required: 1,
    optional: 0,
    "not recorded": 1,
  });
  assert.equal(inRun.byType["unhandled-input"], 1);
  assert.equal(inRun.byType["not recorded"], 1);
  const text = renderReport(report);
  assert.match(text, /required/u);
  assert.doesNotMatch(text, /must-fix/u);
});

test("repeated mistakes link the pull requests", () => {
  const report = build([comment(block(implement)), comment(block(separate))]);
  const top = report.repeated[0];
  assert.equal(top?.mistakeType, "unhandled-input");
  assert.equal(top?.count, 2);
  assert.deepEqual(top?.pullRequests, [{ repository: "o/r", number: 7 }]);
  assert.match(renderReport(report), /https:\/\/github\.com\/o\/r\/pull\/7/u);
});

test("queue wait and run time are medians per operation, with the runs that had no value counted", () => {
  const timed = (
    runId: string,
    queuedSeconds: number | null,
    runSeconds: number | null,
  ) => comment(block(record({ runId, queuedSeconds, runSeconds })));
  // A record written before the fields existed has neither key.
  const older = block(record({ runId: "older" })).replace(
    /^ *"(?:queuedSeconds|runSeconds)": null,\n/gmu,
    "",
  );
  assert.doesNotMatch(older, /queuedSeconds|runSeconds/u);
  const report = build([
    timed("a", 0, 100),
    timed("b", 600, 300),
    timed("c", 61, 200),
    timed("d", null, 1000),
    comment(older),
    comment(block(explore)),
  ]);
  assert.deepEqual(report.times, {
    implement: {
      queued: { median: 61, missing: 2 },
      run: { median: 250, missing: 1 },
    },
    explore: {
      queued: { median: "not-recorded", missing: 1 },
      run: { median: "not-recorded", missing: 1 },
    },
  });
  const text = renderReport(report);
  assert.match(text, /^\| implement \| 61 \| 2 \| 250 \| 1 \|$/mu);
  assert.match(
    text,
    /^\| explore \| not recorded \| 1 \| not recorded \| 1 \|$/mu,
  );
});

test("comments with a record marker that does not parse count as no record", () => {
  const old = `<!-- software-factory-run-record:old -->\n### Run record\n\n\`\`\`json\n{"schema":1}\n\`\`\``;
  const report = build([
    comment(old),
    comment("just a comment"),
    comment(block(implement)),
  ]);
  assert.equal(report.noRecord, 1);
  assert.equal(report.records, 1);
});

test("comments outside the date range are left out", () => {
  const report = build([
    comment(block(implement), "2026-12-01T00:00:00Z"),
    comment(block(separate), "2026-12-26T00:00:00Z"),
  ]);
  assert.equal(report.records, 0);
});

test("counts by operation and stop category", () => {
  const report = build([comment(block(implement)), comment(block(explore))]);
  assert.equal(report.byOperation.implement, 1);
  assert.equal(report.byOperation.explore, 1);
  assert.deepEqual(report.byStopCategory, {
    implement: { completed: 1 },
    explore: { completed: 1 },
  });
});

test("stop categories are counted per operation and the Implement rate is printed against the baseline", () => {
  const failed = record({ runId: "run-9", stopCategory: "check-failure" });
  const report = build([
    comment(block(implement)),
    comment(block(failed)),
    comment(block(explore)),
  ]);
  assert.deepEqual(report.byStopCategory.implement, {
    completed: 1,
    "check-failure": 1,
  });
  assert.match(
    renderReport(report),
    /Implement: 1 of 2 runs ended completed \(50%\); baseline 8 of 20 on 2026-12-04/u,
  );
});

test("a checks phase of a review run counts as Checks, with tokens not applicable", () => {
  const review = record({
    operation: "review",
    runId: "run-4",
    phases: [
      { name: "review", attempt: 1, seconds: 20 },
      { name: "checks", attempt: 1, seconds: 15 },
    ],
    cost: {
      run: tokens(0),
      phases: [
        { name: "review", attempt: 1, tokens: tokens(200) },
        { name: "checks", attempt: 1, tokens: "not-reported" },
      ],
    },
  });
  const report = build([comment(block(review))]);
  const byName = new Map(report.steps.map((step) => [step.name, step]));
  assert.equal(byName.get("Separate PR review")?.seconds, 20);
  assert.equal(byName.get("Separate PR review")?.missingTokens, 0);
  assert.equal(byName.get("Checks")?.seconds, 15);
  assert.equal(byName.get("Checks")?.tokens, "not-applicable");
});

test("a review with no fix list and no fix count is shown as not recorded, not as zero fixes", () => {
  const unknown = record({
    runId: "run-5",
    review: { ...gate(null), fixed: null },
  });
  const report = build([comment(block(unknown))]);
  const inRun = report.fixes["Review inside the run"];
  assert.equal(inRun.total, 0);
  assert.equal(inRun.reviewsWithoutFixCount, 1);
  assert.match(renderReport(report), /Reviews with no fix count recorded: 1/u);
});

test("repeated mistakes rank by distinct pull requests, then by fixes", () => {
  const fix = (mistakeType: GateFix["mistakeType"]): GateFix => ({
    severity: "optional",
    mistakeType,
  });
  const one = record({
    runId: "run-6",
    pullRequest: 1,
    review: gate([1, 2, 3, 4, 5].map(() => fix("duplication-readability"))),
  });
  const two = record({
    runId: "run-7",
    pullRequest: 2,
    review: gate([fix("wrong-logic-or-performance")]),
  });
  const three = record({
    runId: "run-8",
    pullRequest: 3,
    review: gate([fix("wrong-logic-or-performance")]),
  });
  const report = build([one, two, three].map((r) => comment(block(r))));
  assert.deepEqual(
    report.repeated.map((entry) => [entry.mistakeType, entry.count]),
    [
      ["wrong-logic-or-performance", 2],
      ["duplication-readability", 5],
    ],
  );
  assert.match(renderReport(report), /5 fixes in 1 pull requests/u);
});

test("fetchComments asks the given gh runner for the repository since the day and reads its lines", () => {
  const calls: string[][] = [];
  const lines = [
    JSON.stringify({ body: "one", createdAt: "2026-12-19T01:00:00Z" }),
    "",
    JSON.stringify({ body: "two", createdAt: "2026-12-20T01:00:00Z" }),
    JSON.stringify({ body: 3 }),
  ].join("\n");
  const comments = fetchComments("o/r", "2026-12-18", (args) => {
    calls.push(args);
    return lines;
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.includes("--paginate"));
  assert.ok(
    calls[0]?.some((arg) =>
      arg.startsWith("repos/o/r/issues/comments?since=2026-12-18T00:00:00Z"),
    ),
  );
  assert.deepEqual(comments, [
    { repository: "o/r", body: "one", createdAt: "2026-12-19T01:00:00Z" },
    { repository: "o/r", body: "two", createdAt: "2026-12-20T01:00:00Z" },
  ]);
});

test("parseArguments reads repositories and the range, and names each invalid argument", () => {
  assert.deepEqual(
    parseArguments([
      "--repo",
      "o/r",
      "--repo",
      "o/s",
      "--since",
      "2026-12-18",
      "--until",
      "2026-12-25",
    ]),
    {
      repositories: ["o/r", "o/s"],
      range: { since: "2026-12-18", until: "2026-12-25" },
    },
  );
  const since = ["--since", "2026-12-18"];
  assert.throws(() => parseArguments(since), /at least one --repo/u);
  assert.throws(
    () => parseArguments(["--repo", "nope", ...since]),
    /owner\/repo/u,
  );
  assert.throws(
    () => parseArguments(["--repo", "o/r", "--since", "yesterday"]),
    /--since as YYYY-MM-DD/u,
  );
  assert.throws(
    () => parseArguments(["--repo", "o/r", ...since, "--until", "soon"]),
    /--until as YYYY-MM-DD/u,
  );
  assert.throws(() => parseArguments(["--bogus", "x"]), /Unknown argument/u);
});

test("the weights sentence names the weights the report used", () => {
  const report = buildReport(
    [comment(block(implement))],
    { since: "2026-12-18" },
    { cacheRead: 0.5, cacheWrite: 3, output: 7 },
  );
  assert.match(
    renderReport(report),
    /cache reads at 0\.5, cache writes at 3 and output at 7/u,
  );
});

test("a gate saved without any fix count or list is not recorded, not zero fixes", () => {
  const body = block(record({ runId: "run-10", review: gate(null) }))
    .replace(/^ *"findings": null,\n/mu, "")
    .replace(/^ *"fixed": null,\n/mu, "")
    .replace(/^ *"fixes": null,\n/mu, "");
  assert.doesNotMatch(body, /"fixed"/u);
  const inRun = build([comment(body)]).fixes["Review inside the run"];
  assert.equal(inRun.total, 0);
  assert.equal(inRun.reviewsWithoutFixCount, 1);
});

test("a mistake with fixes but no pull request does not read as 'in 0 pull requests'", () => {
  const none = record({
    runId: "run-11",
    pullRequest: null,
    review: gate([
      { severity: "optional", mistakeType: "wrong-logic-or-performance" },
    ]),
  });
  const text = renderReport(build([comment(block(none))]));
  assert.doesNotMatch(text, /in 0 pull requests/u);
  assert.match(
    text,
    /wrong-logic-or-performance: 1 fixes, no pull request recorded/u,
  );
});

test("the repeated-mistakes heading says both reviews are pooled", () => {
  assert.match(
    renderReport(build([comment(block(implement))])),
    /Mistakes repeated most \(fixes of the review inside the run and the separate PR review together\):/u,
  );
});

test("the same run record read twice is counted once", () => {
  const same = comment(block(implement));
  const report = build([same, same]);
  assert.equal(report.records, 1);
  assert.equal(report.byOperation.implement, 1);
  assert.equal(report.fixes["Review inside the run"].total, 2);
});

test("parseArguments rejects a day that is not on the calendar and a range that ends before it starts", () => {
  assert.throws(
    () => parseArguments(["--repo", "o/r", "--since", "2026-13-45"]),
    /--since as YYYY-MM-DD/u,
  );
  assert.throws(
    () =>
      parseArguments([
        "--repo",
        "o/r",
        "--since",
        "2026-12-18",
        "--until",
        "2026-02-30",
      ]),
    /--until as YYYY-MM-DD/u,
  );
  assert.throws(
    () =>
      parseArguments([
        "--repo",
        "o/r",
        "--since",
        "2026-12-18",
        "--until",
        "2026-12-01",
      ]),
    /--until must not be before --since/u,
  );
});

test("repeated mistakes list their pull requests in number order", () => {
  const prs = [9, 10].map((number) =>
    comment(
      block(
        record({
          runId: `run-pr-${number}`,
          pullRequest: number,
          review: gate([{ severity: "optional", mistakeType: "other" }]),
        }),
      ),
    ),
  );
  const text = renderReport(build(prs));
  assert.match(text, /pull\/9 https:\/\/github\.com\/o\/r\/pull\/10/u);
});

const cached = (
  runId: string,
  cacheWrite: number,
  peakContext: number,
  over: Partial<RunRecord> = {},
) =>
  record({
    operation: "review",
    runId,
    cost: {
      run: { ...tokens(1000), cacheWrite, peakContext },
      phases: [],
    },
    ...over,
  });

test("cache writes per peak context are a median per operation and day, with the runs beside it", () => {
  const on = (day: string, run: RunRecord) =>
    comment(block(run), `${day}T10:00:00Z`);
  const report = build([
    on("2026-12-20", cached("a", 80, 100)),
    on("2026-12-20", cached("b", 90, 100)),
    on("2026-12-20", cached("c", 300, 100)),
    on("2026-12-21", cached("d", 200, 100)),
    on("2026-12-21", cached("e", 300, 100)),
    // No peak context, no cache writes (Codex keeps no figure) and no usage.
    on("2026-12-21", cached("f", 300, 0)),
    on("2026-12-21", cached("g", 0, 100)),
    on("2026-12-21", explore),
    // One of its model phases reported no tokens, so its sum is too low.
    on(
      "2026-12-21",
      cached("i", 100, 100, {
        phases: [{ name: "review", attempt: 1, seconds: 1 }],
      }),
    ),
    on("2026-12-20", cached("h", 150, 100, { operation: "implement" })),
  ]);
  assert.deepEqual(report.cache, [
    {
      day: "2026-12-20",
      operation: "implement",
      ratio: { median: 1.5, missing: 0 },
      runs: 1,
    },
    {
      day: "2026-12-20",
      operation: "review",
      ratio: { median: 0.9, missing: 0 },
      runs: 3,
    },
    {
      day: "2026-12-21",
      operation: "explore",
      ratio: { median: "not-recorded", missing: 1 },
      runs: 1,
    },
    {
      day: "2026-12-21",
      operation: "review",
      ratio: { median: 2.5, missing: 3 },
      runs: 5,
    },
  ]);
  const text = renderReport(report);
  assert.match(text, /^\| Day \| explore \| implement \| review \|$/mu);
  assert.match(
    text,
    /^\| 2026-12-20 \| no runs \| 1\.50 \(1\) \| 0\.90 \(3\) \|$/mu,
  );
  assert.match(
    text,
    /^\| 2026-12-21 \| not recorded \(0 of 1\) \| no runs \| 2\.50 \(2\), 3 not recorded \|$/mu,
  );
});

const sized = (
  runId: string,
  pullRequest: number | null,
  input: number,
  seconds: number,
  over: Partial<RunRecord> = {},
) =>
  record({
    runId,
    pullRequest,
    runSeconds: seconds * 2,
    phases: [{ name: "implementation", attempt: 1, seconds }],
    cost: {
      run: { ...tokens(input), cacheRead: 0, cacheWrite: 0 },
      phases: [{ name: "implementation", attempt: 1, tokens: tokens(input) }],
    },
    ...over,
  });

test("completed runs are medians of weighted tokens and time per operation and size band", () => {
  const sizes = new Map(
    [149, 150, 499, 500].map((lines) => [
      `https://github.com/o/r/pull/${lines}`,
      lines,
    ]),
  );
  const asked: number[][] = [];
  const runs = [
    sized("a", 149, 1000, 10),
    sized("b", 150, 2000, 20),
    sized("c", 499, 4000, 40),
    sized("d", 500, 8000, 80),
    // Its size cannot be read, and one has no pull request.
    sized("e", 7, 100, 1),
    sized("f", null, 300, 3),
    // Not completed, and an operation that opens no pull request.
    sized("g", 149, 1, 1, { stopCategory: "check-failure" }),
    explore,
  ];
  const report = buildReport(
    runs.map((run) => comment(block(run))),
    { since: "2026-12-18" },
    DEFAULT_WEIGHTS,
    (pullRequests) => {
      asked.push(
        pullRequests.map(({ number }) => number).sort((a, b) => a - b),
      );
      return sizes;
    },
  );
  assert.deepEqual(asked, [[7, 149, 150, 499, 500]]);
  assert.deepEqual(
    report.sizes.map(({ operation, band, runs: count, tokens: cost }) => [
      operation,
      band,
      count,
      cost.median,
    ]),
    [
      ["implement", "under 150", 1, 1000],
      ["implement", "150 to 499", 2, 3000],
      ["implement", "500 or more", 1, 8000],
      ["implement", "not recorded", 2, 200],
    ],
  );
  const text = renderReport(report);
  assert.match(
    text,
    /^\| implement \| 150 to 499 \| 2 \| 3000 \(2\) \| 60 \(2\) \| 30 \(2\) \|$/mu,
  );
  assert.match(text, /^\| implement \| not recorded \| 2 \|/mu);
  assert.match(text, /lockfiles/u);
});

test("a run with a phase missing tokens or seconds has no cost or time, and an empty band is not zero", () => {
  const partial = sized("a", 1, 1000, 10, {
    runSeconds: null,
    phases: [
      { name: "implementation", attempt: 1, seconds: 10 },
      { name: "review", attempt: 1, seconds: null },
      { name: "checks", attempt: 1, seconds: 5 },
    ],
  });
  const text = renderReport(build([comment(block(partial))]));
  assert.match(
    text,
    /^\| implement \| not recorded \| 1 \| not recorded \(0\) \| not recorded \(0\) \| not recorded \(0\) \|$/mu,
  );
  assert.match(
    text,
    /^\| implement \| under 150 \| 0 \| not recorded \(0\) \|/mu,
  );
});
