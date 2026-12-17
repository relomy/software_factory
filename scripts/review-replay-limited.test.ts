import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareReports,
  formatComparison,
  parseReport,
  scoreDefects,
  type ReplayEntry,
  type ReplayReport,
} from "./review-replay.ts";
import { parseManifest } from "./review-replay-manifest-parser.ts";

const read = (name: string) =>
  readFileSync(new URL(name, import.meta.url), "utf8");
const checkedIn = () => parseManifest(read("review-replay-manifest.json"));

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

test("the added defects match the review text that finds them and not loose wording", () => {
  const manifest = checkedIn();
  const named = (id: string) => {
    const found = manifest.pullRequests
      .flatMap(({ defects }) => defects)
      .find((entry) => entry.id === id);
    assert.ok(found, id);
    return found;
  };
  const score = (id: string, text: string) =>
    scoreDefects([named(id)], [{ source: "finding", text }])[0]?.result;
  const text = (id: string, said: string) =>
    scoreDefects([named(id)], [{ source: "finding", text: said }])[0]
      ?.matchedText;
  // A real-run-only defect is could-not-run either way; only a could-not-run row gives it matching text.
  assert.equal(
    text(
      "replay-cannot-pass-claude-token-file",
      "The harness has no --claude-token-file option, so a Claude replay cannot authenticate.",
    ),
    null,
  );
  assert.equal(
    text(
      "replay-cannot-pass-claude-token-file",
      "The report never records a credential value.",
    ),
    null,
  );
  assert.equal(
    score(
      "stray-sed-backup-files",
      "Three files named scripts/dashboard.test.ts-E are committed by accident.",
    ),
    "matched",
  );
  assert.equal(
    score("stray-sed-backup-files", "The -E flag is not used here."),
    "not-matched",
  );
});

test("a defect may name what limits a review from confirming it, and the score carries it", () => {
  const limitedBy = "sandbox: /bin/ps denied (#1147)";
  const manifest = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      pullRequests: [
        {
          repository: "a/b",
          number: 1,
          defects: [
            { id: "x", text: "t", keywords: ["k"], limitedBy },
            { id: "y", text: "t", keywords: ["k"] },
          ],
        },
      ],
    }),
  );
  const defects = manifest.pullRequests[0]?.defects ?? [];
  assert.equal(defects[0]?.limitedBy, limitedBy);
  assert.equal("limitedBy" in (defects[1] ?? {}), false);
  const [limited, plain] = scoreDefects(defects, []);
  assert.equal(limited?.limitedBy, limitedBy);
  assert.equal("limitedBy" in (plain ?? {}), false);
  const bad = (value: unknown) =>
    JSON.stringify({
      schemaVersion: 1,
      pullRequests: [
        {
          repository: "a/b",
          number: 1,
          defects: [{ id: "x", text: "t", keywords: ["k"], limitedBy: value }],
        },
      ],
    });
  assert.throws(() => parseManifest(bad("")), /a\/b#1.*defect x.*limitedBy/);
  assert.throws(() => parseManifest(bad(3)), /defect x.*limitedBy/);
});

test("only the 1124 and 1128 defects a review cannot confirm by running tests are marked limited", () => {
  const manifest = checkedIn();
  const limited = manifest.pullRequests
    .flatMap(({ defects }) => defects)
    .filter(({ limitedBy }) => limitedBy)
    .map(({ id, limitedBy }) => [id, limitedBy]);
  assert.deepEqual(limited, [
    ["implement-test-cannot-fail", "PR body says it is fixed"],
    ["rebuilt-env-escapes-sweep", "sandbox: /bin/ps denied (#1147)"],
  ]);
});

test("a comparison shows what limits a defect the candidate did not match, next to it", () => {
  const limitedBy = "sandbox: /bin/ps denied (#1147)";
  const base = report([entryWith({})]);
  const candidate = report([
    entryWith({
      defects: [
        { id: "d1", result: "not-matched", matchedText: null, limitedBy },
        { id: "d2", result: "matched", matchedText: "t", limitedBy },
      ],
    }),
  ]);
  const text = formatComparison(compareReports(base, candidate));
  assert.match(text, /not matched, limited: d1 \(sandbox: \/bin\/ps denied/);
  assert.equal(text.includes("d2 ("), false);
});

test("a comparison prints each report's note, so a hand-written baseline is not read as a replay", () => {
  const base = {
    ...report([entryWith({})]),
    note: "Written by hand from the six Review runs in #1139, not by a replay.",
  };
  const text = formatComparison(compareReports(base, report([entryWith({})])), [
    ["baseline", base.note],
    ["candidate", undefined],
  ]);
  assert.match(text, /^baseline note: Written by hand.*not by a replay\./);
  assert.equal(text.includes("candidate note"), false);
});

test("the checked-in baseline carries a note that says it was written by hand", () => {
  const baseline = parseReport(read("review-replay-baseline.json"));
  assert.match(baseline.note ?? "", /^Written by hand/);
});

const scoreOf = (id: string, items: Parameters<typeof scoreDefects>[1]) => {
  const defect = checkedIn()
    .pullRequests.flatMap(({ defects }) => defects)
    .find((entry) => entry.id === id);
  assert.ok(defect, id);
  return scoreDefects([defect], items)[0]?.result;
};

test("reviewer-ps-denied is a could-not-run count, never a caught defect", () => {
  assert.equal(
    scoreOf("reviewer-ps-denied", [
      { source: "finding", text: "ps is denied in the sandbox" },
    ]),
    "could-not-run",
  );
  assert.equal(scoreOf("reviewer-ps-denied", []), "could-not-run");
});

test("the token-file defect leaves the defect score in every case and only a could-not-run row gives it matching text", () => {
  assert.equal(
    scoreOf("replay-cannot-pass-claude-token-file", [
      {
        source: "audit.couldNotRun",
        text: "audit.couldNotRun: replay --claude-token-file: no Claude token in the sandbox",
      },
    ]),
    "could-not-run",
  );
  assert.equal(
    scoreOf("replay-cannot-pass-claude-token-file", [
      { source: "finding", text: "no --claude-token-file is passed on" },
    ]),
    "could-not-run",
  );
  assert.equal(
    scoreOf("replay-cannot-pass-claude-token-file", []),
    "could-not-run",
  );
});

test("the wordings these reviews used match their defects", () => {
  assert.equal(
    scoreOf("docs-describe-old-cleanup", [
      {
        source: "finding",
        text: "The body claimed the cleanup change updated a docs note. None were in the diff.",
      },
    ]),
    "matched",
  );
  assert.equal(
    scoreOf("host-check-reads-no-file", [
      {
        source: "finding",
        text: "the check inspects ACL entries and does not read the file",
      },
    ]),
    "matched",
  );
  assert.equal(
    scoreOf("show-more-fetch-capped", [
      {
        source: "finding",
        text: "The Show more link fetches 100 rows but the constant 50 limit caps it",
      },
    ]),
    "matched",
  );
});

test("a scoring that is not a known one is refused", () => {
  assert.throws(
    () =>
      parseManifest(
        JSON.stringify({
          schemaVersion: 1,
          pullRequests: [
            {
              repository: "a/b",
              number: 1,
              defects: [
                { id: "x", text: "t", keywords: ["k"], scoring: "odd" },
              ],
            },
          ],
        }),
      ),
    /scoring must be one of/u,
  );
});
