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
  assert.equal(
    score(
      "replay-cannot-pass-claude-token-file",
      "The harness has no --claude-token-file option, so a Claude replay cannot authenticate.",
    ),
    "matched",
  );
  assert.equal(
    score(
      "replay-cannot-pass-claude-token-file",
      "The report never records a credential value.",
    ),
    "not-matched",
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
