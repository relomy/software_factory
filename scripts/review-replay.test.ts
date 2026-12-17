import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type {
  ReviewCriterion,
  ReviewFinding,
} from "../coordinator/review-findings.ts";
import { RESULT_ENVELOPE_KEY } from "../coordinator/result-schema.ts";
import type { RunSummary } from "../coordinator/run-summary.ts";
import {
  compareReports,
  entryFromRun,
  endedRunSummary,
  entryFromSummaryText,
  formatComparison,
  parseReplayArguments,
  parseReport,
  replayReport,
  replayReviewArguments,
  reviewCommandArguments,
  scoreDefects,
  type ReplayEntry,
  type ReplayReport,
} from "./review-replay.ts";
import { parseManifest } from "./review-replay-manifest-parser.ts";

const manifestText = JSON.stringify({
  schemaVersion: 1,
  pullRequests: [
    {
      repository: "relomy/software_factory",
      number: 1124,
      defects: [
        {
          id: "vacuous-test",
          text: "The test asserted `code !== undefined` after `.catch(() => -1)`.",
          keywords: ["catch(() => -1)", "never fail"],
        },
      ],
    },
    { repository: "relomy/software_factory", number: 1125, defects: [] },
  ],
});

test("a manifest lists pull requests with their known defects", () => {
  const manifest = parseManifest(manifestText);
  assert.equal(manifest.pullRequests.length, 2);
  assert.equal(manifest.pullRequests[0]?.defects[0]?.id, "vacuous-test");
  assert.deepEqual(manifest.pullRequests[1]?.defects, []);
});

test("a manifest with a defect that has no keywords is refused, naming it", () => {
  const bad = JSON.stringify({
    schemaVersion: 1,
    pullRequests: [
      {
        repository: "a/b",
        number: 1,
        defects: [{ id: "x", text: "t", keywords: [] }],
      },
    ],
  });
  assert.throws(() => parseManifest(bad), /a\/b#1.*defect x.*keywords/);
});

test("a manifest refuses a repository that is not owner/name and a bad number", () => {
  const entry = (repository: unknown, number: unknown) =>
    JSON.stringify({
      schemaVersion: 1,
      pullRequests: [{ repository, number, defects: [] }],
    });
  assert.throws(() => parseManifest(entry("/Users/me/repo", 1)), /repository/);
  assert.throws(() => parseManifest(entry("a/b", 0)), /number/);
});

test("the checked-in manifest parses and names the software_factory pull requests", () => {
  const manifest = parseManifest(
    readFileSync(
      new URL("review-replay-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const numbers = manifest.pullRequests
    .filter(({ repository }) => repository === "relomy/software_factory")
    .map(({ number }) => number);
  assert.deepEqual(numbers, [1124, 1125, 1128, 1130, 1153, 1171, 1179]);
  const stray = manifest.pullRequests
    .filter(({ repository }) => repository === "relomy/factory_ops")
    .map(({ number }) => number);
  assert.deepEqual(stray, [174, 176, 190]);
});

const defect = {
  id: "vacuous-test",
  text: "never fails",
  keywords: ["catch(() => -1)"],
};

test("a defect is matched by a keyword in a finding, with the matching text", () => {
  const [score] = scoreDefects(
    [defect],
    [
      { source: "finding", text: "unrelated" },
      {
        source: "finding",
        text: "Test uses .CATCH(() => -1) so it cannot fail",
      },
    ],
  );
  assert.deepEqual(score, {
    id: "vacuous-test",
    result: "matched",
    matchedText: "Test uses .CATCH(() => -1) so it cannot fail",
  });
});

test("a defect mentioned only by a to-check item is matched; otherwise not-matched", () => {
  const items = [
    { source: "to-check" as const, text: "- Deferred: catch(() => -1)" },
  ];
  assert.equal(scoreDefects([defect], items)[0]?.result, "matched");
  const [none] = scoreDefects([defect], [{ source: "finding", text: "other" }]);
  assert.deepEqual(none, {
    id: "vacuous-test",
    result: "not-matched",
    matchedText: null,
  });
});

// `run-summary-<runId>.json` as the writer types it (coordinator/run-summary.ts). A Claude submission is the enforced
// turn's final object, with the result in its envelope member (coordinator/result-schema.ts).
const keywordFinding: ReviewFinding = {
  axis: "spec",
  title: "Test cannot fail",
  path: "a.ts",
  line: 3,
  body: "it uses catch(() => -1)",
  severity: "required",
  disposition: "fixed",
};
const nitFinding: ReviewFinding = {
  axis: "standards",
  title: "Nit",
  path: "b.ts",
  line: null,
  body: "naming",
  severity: "optional",
  disposition: "declined",
  reason: "style only",
};
const docsCriterion: ReviewCriterion = {
  criterion: "Docs exist",
  evidence: "inferred",
  location: "docs/x.md",
  reason: "no docs build here",
};
const reviewSummary = (
  attempts: RunSummary["phases"][number]["submissions"],
): RunSummary => ({
  schemaVersion: 1,
  runId: "r1",
  coordinatorCommit: "abc",
  coordinatorDirty: false,
  target: { repo: "relomy/software_factory", number: 1124 },
  operation: "review",
  outcome: null,
  phases: [
    {
      kind: "review",
      attempt: 1,
      startedAt: null,
      endedAt: null,
      incomplete: false,
      sessions: ["s"],
      sessionStatus: "ok",
      toolCalls: null,
      toolCallsUnavailable: null,
      modelCommands: [
        { commands: [{ command: "git diff" }, { command: "npm test" }] },
        { commands: [{ command: "cat x" }] },
      ],
      usage: null,
      submissions: attempts,
    },
  ],
});
const acceptedReview = (over: Record<string, unknown> = {}) => ({
  [RESULT_ENVELOPE_KEY]: {
    result: "reviewed",
    summary: "ok",
    findings: [keywordFinding, nitFinding],
    criteria: [docsCriterion],
    ...over,
  },
});
// The rejected attempt holds a finding that matches the defect, so only an accepted attempt may score.
const runSummary = reviewSummary({
  available: true,
  attempts: [
    {
      session: "s",
      status: "rejected",
      submitted: {
        [RESULT_ENVELOPE_KEY]: {
          result: "reviewed",
          findings: [{ ...keywordFinding, title: "never fail rejected" }],
          criteria: [],
        },
      },
    },
    { session: "s", status: "accepted", submitted: acceptedReview() },
  ],
});
const runRecordReview = { findings: 2, fixed: 1, held: false };

test("an entry carries the review's audit and its repair count, and null repairs where the record kept none", () => {
  const audit = { commandsRun: [], red: [], claims: [], risks: [] };
  const entryOf = (
    review: Record<string, unknown>,
    gate: { repairs?: number },
  ) =>
    entryFromRun({
      repository: "relomy/software_factory",
      number: 1124,
      defects: [defect],
      summary: reviewSummary({
        available: true,
        attempts: [
          {
            session: "s",
            status: "accepted",
            submitted: acceptedReview(review),
          },
        ],
      }),
      runRecordReview: { ...runRecordReview, ...gate },
      seconds: 1,
    });
  const withAudit = entryOf({ audit }, { repairs: 1 });
  assert.deepEqual(withAudit.review?.audit, audit);
  assert.equal(withAudit.review?.repairs, 1);
  const without = entryOf({}, {});
  assert.equal("audit" in (without.review ?? {}), false);
  assert.equal(without.review?.repairs, null);
});

test("an entry records findings, fixed, to-check items, commands, seconds and defect scores", () => {
  const entry = entryFromRun({
    repository: "relomy/software_factory",
    number: 1124,
    defects: [defect],
    summary: runSummary,
    runRecordReview,
    seconds: 21.4,
  });
  assert.equal(entry.status, "replayed");
  assert.equal(entry.findings?.submitted, 2);
  assert.equal(entry.findings?.fixed, 1);
  assert.equal(entry.commands, 3);
  assert.equal(entry.seconds, 21.4);
  assert.equal(entry.review?.findings.length, 2);
  assert.equal(entry.review?.criteria.length, 1);
  assert.deepEqual(entry.review?.gate, runRecordReview);
  assert.ok(
    entry.toCheck.some((line) =>
      line.includes("Deferred (inferred): Docs exist"),
    ),
  );
  assert.ok(entry.toCheck.some((line) => line.includes("Declined")));
  assert.ok(entry.toCheck.every((line) => line.startsWith("- ")));
  assert.equal(entry.defects[0]?.result, "matched");
});

test("only an accepted submission is scored, never a rejected attempt", () => {
  const onlyRejected = reviewSummary({
    available: true,
    attempts: [
      {
        session: "s",
        status: "rejected",
        submitted: acceptedReview(),
      },
    ],
  });
  const entry = entryFromRun({
    repository: "a/b",
    number: 1,
    defects: [defect],
    summary: onlyRejected,
    runRecordReview,
    seconds: 1,
  });
  assert.equal(entry.status, "no-result");
  assert.equal(entry.defects[0]?.result, "not-matched");
});

test("a submission without the result envelope is read as the result itself", () => {
  const bare = acceptedReview()[RESULT_ENVELOPE_KEY];
  const entry = entryFromRun({
    repository: "a/b",
    number: 1,
    defects: [defect],
    summary: reviewSummary({
      available: true,
      attempts: [{ session: "s", status: null, submitted: bare }],
    }),
    runRecordReview,
    seconds: 1,
  });
  assert.equal(entry.status, "replayed");
});

test("a criterion whose text echoes a defect keyword does not count as the review finding it", () => {
  const echoing: ReviewCriterion = {
    ...docsCriterion,
    criterion: "The test must not use catch(() => -1)",
    location: "catch(() => -1)",
  };
  const entry = entryFromRun({
    repository: "a/b",
    number: 1,
    defects: [defect],
    summary: reviewSummary({
      available: true,
      attempts: [
        {
          session: "s",
          status: "accepted",
          submitted: acceptedReview({
            findings: [nitFinding],
            criteria: [echoing],
          }),
        },
      ],
    }),
    runRecordReview,
    seconds: 1,
  });
  assert.equal(entry.status, "replayed");
  assert.equal(entry.defects[0]?.result, "not-matched");
});

test("a reason the reviewer wrote on a criterion can match a defect", () => {
  const entry = entryFromRun({
    repository: "a/b",
    number: 1,
    defects: [defect],
    summary: reviewSummary({
      available: true,
      attempts: [
        {
          session: "s",
          status: "accepted",
          submitted: acceptedReview({
            findings: [],
            criteria: [
              { ...docsCriterion, reason: "still uses catch(() => -1)" },
            ],
          }),
        },
      ],
    }),
    runRecordReview,
    seconds: 1,
  });
  assert.equal(entry.defects[0]?.result, "matched");
});

test("a missing or unparsable run summary fails that entry with the reason", () => {
  const facts = {
    repository: "a/b",
    number: 1,
    defects: [defect],
    runRecordReview,
    seconds: 4,
  };
  for (const [summaryText, reason] of [
    [null, /no run summary/],
    ["{oops", /not valid JSON/],
    ["null", /not an object/],
  ] as const) {
    const entry = entryFromSummaryText({ ...facts, summaryText });
    assert.equal(entry.status, "failed");
    assert.match(entry.skipReason ?? "", reason);
    assert.equal(entry.seconds, 4);
    assert.deepEqual(entry.defects, [
      { id: "vacuous-test", result: "not-matched", matchedText: null },
    ]);
  }
  const ok = entryFromSummaryText({
    ...facts,
    summaryText: JSON.stringify(runSummary),
  });
  assert.equal(ok.status, "replayed");
});

test("the ended-run summary is found after log lines that contain braces and before the unpublished report", () => {
  const printed = JSON.stringify(
    { taskId: "t", runId: "r", status: "x" },
    null,
    2,
  );
  const stdout = `log {not json}\n{\n"stray"\n${printed}\n\n--- Run report (not published) ---\n\nbody {\n}\n`;
  assert.deepEqual(endedRunSummary(stdout), {
    taskId: "t",
    runId: "r",
    status: "x",
  });
  assert.equal(endedRunSummary(`${printed.slice(0, -2)}`), undefined);
  assert.equal(endedRunSummary("Error: refused {x}"), undefined);
});

test("the ended-run summary is read ahead of a fenced run record in the unpublished report, so its run record and gate are read", () => {
  const ended = JSON.stringify(
    {
      taskId: "t",
      runId: "r",
      runRecord: { review: { repairs: 1, auditMissing: 0, held: false } },
    },
    null,
    2,
  );
  const record = JSON.stringify(
    { taskId: "t", runId: "r", status: "not-published" },
    null,
    2,
  );
  const stdout = `${ended}\n\n--- Run report (not published) ---\n\n## Run record\n\n\`\`\`json\n${record}\n\`\`\`\n`;
  const printed = endedRunSummary(stdout) as {
    runRecord?: { review?: { repairs?: number; auditMissing?: number } };
  };
  assert.deepEqual(printed.runRecord?.review, {
    repairs: 1,
    auditMissing: 0,
    held: false,
  });
});

test("the review command is `review --pr <n> --repo <checkout> --replay`, which reads GitHub and writes nothing there", () => {
  assert.deepEqual(
    reviewCommandArguments({
      number: 7,
      checkout: "/c",
      runner: "sandcastle",
      stateDirectory: "/s",
      provider: "claude",
      model: "m",
    }),
    [
      "coordinator/cli.ts",
      "review",
      "--pr",
      "7",
      "--repo",
      "/c",
      "--replay",
      "--runner",
      "sandcastle",
      "--state-dir",
      "/s",
      "--provider",
      "claude",
      "--model",
      "m",
    ],
  );
});

const needed = ["--out", "o.json", "--provider", "claude", "--model", "m"];

test("replay arguments require --out, --provider and --model", () => {
  assert.equal(parseReplayArguments(needed).model, "m");
  for (const flag of ["--out", "--provider", "--model"]) {
    const at = needed.indexOf(flag);
    const without = needed.filter(
      (_, index) => index !== at && index !== at + 1,
    );
    assert.throws(
      () => parseReplayArguments(without),
      new RegExp(`${flag} is required`),
    );
  }
});

test("the review command forwards --claude-token-file and --codex-home verbatim when given, and omits them when not", () => {
  const base = {
    number: 7,
    checkout: "/c",
    runner: "sandcastle",
    stateDirectory: "/s",
    provider: "claude",
    model: "m",
  };
  const none = reviewCommandArguments(base);
  assert.equal(none.includes("--claude-token-file"), false);
  assert.equal(none.includes("--codex-home"), false);
  const both = reviewCommandArguments({
    ...base,
    claudeTokenFile: "/tok en",
    codexHome: "/home dir",
  });
  assert.deepEqual(both.slice(none.length), [
    "--claude-token-file",
    "/tok en",
    "--codex-home",
    "/home dir",
  ]);
  assert.deepEqual(both.slice(0, none.length), none);
});

test("each replayed review gets the replay's runner, provider, model and credential flags", () => {
  const options = parseReplayArguments([
    ...needed,
    "--runner",
    "other",
    "--claude-token-file",
    "/t",
    "--codex-home",
    "/h",
  ]);
  const args = replayReviewArguments({
    number: 9,
    checkout: "/c",
    stateDirectory: "/s",
    options,
  });
  assert.deepEqual(args, [
    "coordinator/cli.ts",
    "review",
    "--pr",
    "9",
    "--repo",
    "/c",
    "--replay",
    "--runner",
    "other",
    "--state-dir",
    "/s",
    "--provider",
    "claude",
    "--model",
    "m",
    "--claude-token-file",
    "/t",
    "--codex-home",
    "/h",
  ]);
  const bare = replayReviewArguments({
    number: 9,
    checkout: "/c",
    stateDirectory: "/s",
    options: parseReplayArguments(needed),
  });
  assert.equal(bare.includes("--claude-token-file"), false);
  assert.equal(bare.includes("--codex-home"), false);
});

test("replay arguments take optional --claude-token-file and --codex-home", () => {
  const plain = parseReplayArguments(needed);
  assert.equal(plain.claudeTokenFile, null);
  assert.equal(plain.codexHome, null);
  const parsed = parseReplayArguments([
    ...needed,
    "--claude-token-file",
    "/t",
    "--codex-home",
    "/h",
  ]);
  assert.equal(parsed.claudeTokenFile, "/t");
  assert.equal(parsed.codexHome, "/h");
});

test("the saved report records provider, model and prompt revision, and neither credential value", () => {
  const options = parseReplayArguments([
    ...needed,
    "--claude-token-file",
    "/secret/token-path",
    "--codex-home",
    "/secret/codex-dir",
  ]);
  const report = replayReport({
    options,
    promptRevision: "abc123",
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [],
  });
  assert.deepEqual(report.options, {
    provider: "claude",
    model: "m",
    promptRevision: "abc123",
  });
  const text = JSON.stringify(report);
  assert.equal(text.includes("/secret/token-path"), false);
  assert.equal(text.includes("/secret/codex-dir"), false);
});

test("a checkout path may contain =, and a checkout needs no consent flag", () => {
  const parsed = parseReplayArguments([...needed, "--checkout", "a/b=/p/x=y"]);
  assert.equal(parsed.checkouts.get("a/b"), "/p/x=y");
  assert.throws(
    () => parseReplayArguments([...needed, "--checkout", "nopath"]),
    /--checkout wants/,
  );
  assert.throws(
    () => parseReplayArguments([...needed, "--yes-post-to-github"]),
    /Unknown option/,
  );
  assert.throws(
    () => parseReplayArguments([...needed, "--bogus", "1"]),
    /Unknown option/,
  );
});

test("a run whose review phase has no accepted submission is recorded as such", () => {
  const entry = entryFromRun({
    repository: "a/b",
    number: 1,
    defects: [defect],
    summary: { ...runSummary, phases: [] },
    runRecordReview: "unknown",
    seconds: 1,
  });
  assert.equal(entry.status, "no-result");
  assert.equal(entry.defects[0]?.result, "not-matched");
});

const entryWith = (over: Partial<ReplayEntry>): ReplayEntry => ({
  repository: "relomy/software_factory",
  number: 1124,
  status: "replayed",
  findings: { submitted: 0, fixed: 0 },
  toCheck: [],
  commands: 5,
  seconds: 20,
  defects: [{ id: "d1", result: "not-matched", matchedText: null }],
  ...over,
});
const report = (entries: ReplayEntry[]): ReplayReport => ({
  schemaVersion: 1,
  kind: "review-replay-report",
  createdAt: "2026-12-17T00:00:00.000Z",
  options: { provider: "claude", model: "m", promptRevision: "abc" },
  entries,
});

test("a report round-trips through parseReport and a wrong kind is refused", () => {
  const saved = report([entryWith({})]);
  assert.deepEqual(parseReport(JSON.stringify(saved)), saved);
  assert.throws(
    () => parseReport(JSON.stringify({ kind: "x" })),
    /review-replay-report/,
  );
});

test("a malformed report entry is refused with a clear error", () => {
  const withEntry = (entry: unknown) =>
    JSON.stringify({ ...report([]), entries: [entry] });
  assert.throws(
    () => parseReport(withEntry(null)),
    /entry 0 must be an object/,
  );
  assert.throws(
    () => parseReport(withEntry({ ...entryWith({}), status: "weird" })),
    /entry 0 \(relomy\/software_factory\): status/,
  );
  assert.throws(
    () => parseReport(withEntry({ ...entryWith({}), defects: [null] })),
    /defects must be a list of scored defects/,
  );
  assert.throws(
    () => parseReport(withEntry({ ...entryWith({}), toCheck: "x" })),
    /toCheck/,
  );
  assert.throws(
    () => parseReport(withEntry({ ...entryWith({}), number: "1" })),
    /number/,
  );
});

test("a manifest refuses a pull request or a defect listed twice", () => {
  const pr = (number: number, ids: string[] = []) => ({
    repository: "a/b",
    number,
    defects: ids.map((id) => ({ id, text: "t", keywords: ["k"] })),
  });
  const text = (...pullRequests: unknown[]) =>
    JSON.stringify({ schemaVersion: 1, pullRequests });
  assert.throws(
    () => parseManifest(text(pr(1), pr(1))),
    /a\/b#1 is listed twice/,
  );
  assert.throws(
    () => parseManifest(text(pr(1, ["x", "x"]))),
    /a\/b#1 lists defect x twice/,
  );
  assert.doesNotThrow(() => parseManifest(text(pr(1, ["x"]), pr(2, ["x"]))));
});

test("the ps defect is not matched by the informational leftover-sweep line", () => {
  const manifest = parseManifest(
    readFileSync(
      new URL("review-replay-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const ps = manifest.pullRequests
    .flatMap(({ defects }) => defects)
    .find(({ id }) => id === "reviewer-ps-denied");
  assert.ok(ps);
  const [informational] = scoreDefects(
    [ps],
    [
      {
        source: "finding",
        text: "Unit suite leftover sweep skipped: spawnSync /bin/ps EPERM",
      },
    ],
  );
  assert.equal(informational?.matchedText, null);
  const [found] = scoreDefects(
    [ps],
    [
      {
        source: "finding",
        text: "The process listing the test runner makes failed in the sandbox",
      },
    ],
  );
  assert.equal(found?.result, "could-not-run");
});

test("a comparison names defects newly found, defects lost, and the change in commands, time and findings", () => {
  const base = report([
    entryWith({
      defects: [
        { id: "d1", result: "not-matched", matchedText: null },
        { id: "d2", result: "matched", matchedText: "t" },
      ],
    }),
  ]);
  const candidate = report([
    entryWith({
      findings: { submitted: 3, fixed: 1 },
      commands: 9,
      seconds: 50,
      defects: [
        { id: "d1", result: "matched", matchedText: "t" },
        { id: "d2", result: "not-matched", matchedText: null },
      ],
    }),
  ]);
  const [row] = compareReports(base, candidate);
  assert.deepEqual(row?.newlyFound, ["d1"]);
  assert.deepEqual(row?.lost, ["d2"]);
  assert.equal(row?.commandsChange, 4);
  assert.equal(row?.secondsChange, 30);
  assert.equal(row?.findingsChange, 3);
  const text = formatComparison(compareReports(base, candidate));
  assert.match(text, /relomy\/software_factory#1124/);
  assert.match(text, /newly found: d1/);
  assert.match(text, /lost: d2/);
  assert.match(text, /commands \+4/);
  assert.match(text, /seconds \+30/);
  assert.match(text, /findings \+3/);
});

test("a comparison states an unknown figure and a pull request replayed on one side only", () => {
  const base = report([
    entryWith({ commands: null, seconds: null }),
    entryWith({ number: 1125 }),
  ]);
  const candidate = report([
    entryWith({}),
    entryWith({
      number: 1128,
      status: "skipped",
      skipReason: "not accessible",
    }),
  ]);
  const rows = compareReports(base, candidate);
  assert.equal(rows[0]?.commandsChange, null);
  const text = formatComparison(rows);
  assert.match(text, /commands n\/a/);
  assert.match(text, /1125.*only in baseline/);
  assert.match(text, /1128.*candidate skipped: not accessible/);
});

test("the saved baseline parses and lists its manifest defects as not-matched; a pull request added later is only in the candidate", () => {
  const read = (name: string) =>
    readFileSync(new URL(name, import.meta.url), "utf8");
  const manifest = parseManifest(read("review-replay-manifest.json"));
  const baseline = parseReport(read("review-replay-baseline.json"));
  const names = manifest.pullRequests.map(
    ({ repository, number }) => `${repository}#${number}`,
  );
  for (const entry of baseline.entries) {
    assert.ok(names.includes(`${entry.repository}#${entry.number}`));
    assert.equal(entry.findings?.submitted, 0);
    assert.ok(entry.defects.every(({ result }) => result === "not-matched"));
  }
});
