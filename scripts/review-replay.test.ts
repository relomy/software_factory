import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareReports,
  entryFromRun,
  formatComparison,
  parseManifest,
  parseReport,
  scoreDefects,
  type ReplayEntry,
  type ReplayReport,
} from "./review-replay.ts";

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
  assert.deepEqual(numbers, [1124, 1125, 1128, 1130]);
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

// The shape `run-summary-<runId>.json` has (coordinator/README.md, "Ended-run output"; coordinator/run-summary.ts).
const runSummary = {
  schemaVersion: 1,
  runId: "r1",
  phases: [
    {
      kind: "review",
      attempt: 1,
      modelCommands: [
        { commands: [{ command: "git diff" }, { command: "npm test" }] },
        { commands: [{ command: "cat x" }] },
      ],
      submissions: {
        available: true,
        attempts: [
          {
            session: "s",
            submitted: { result: "reviewed" },
            status: "rejected",
          },
          {
            session: "s",
            status: "accepted",
            submitted: {
              result: "reviewed",
              summary: "ok",
              findings: [
                {
                  axis: "spec",
                  title: "Test cannot fail",
                  path: "a.ts",
                  line: 3,
                  body: "it uses catch(() => -1)",
                  severity: "major",
                  disposition: "fixed",
                },
                {
                  axis: "standards",
                  title: "Nit",
                  path: "b.ts",
                  line: null,
                  body: "naming",
                  severity: "minor",
                  disposition: "declined",
                  reason: "style only",
                },
              ],
              criteria: [
                {
                  criterion: "Docs exist",
                  evidence: "inferred",
                  location: "docs/x.md",
                  reason: "no docs build here",
                },
              ],
            },
          },
        ],
      },
    },
  ],
};
const runRecordReview = { findings: 2, fixed: 1, held: false };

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
  assert.equal(entry.defects[0]?.result, "matched");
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

test("the saved baseline parses and lists every manifest defect as not-matched", () => {
  const read = (name: string) =>
    readFileSync(new URL(name, import.meta.url), "utf8");
  const manifest = parseManifest(read("review-replay-manifest.json"));
  const baseline = parseReport(read("review-replay-baseline.json"));
  assert.equal(baseline.entries.length, manifest.pullRequests.length);
  for (const entry of baseline.entries) {
    assert.equal(entry.findings?.submitted, 0);
    assert.ok(entry.defects.every(({ result }) => result === "not-matched"));
  }
});
