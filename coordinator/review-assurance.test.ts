import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCommand } from "./model-commands.ts";
import {
  assessReview,
  checkBeforeMergingLines,
  isTestPath,
  reviewFindingsError,
  reviewGateOf,
  reviewOutcome,
  readReviewFindings,
  type ReviewCriterion,
  type ReviewFinding,
} from "./review-findings.ts";

const redRun = {
  command: "npm test -- a.test.ts",
  exitCode: 1,
  reverted: "reverted src/a.ts to the base",
};
const tested = (extra: Partial<ReviewCriterion> = {}): ReviewCriterion => ({
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts",
  redRun,
  ...extra,
});
const inferred = (reason: string): ReviewCriterion => ({
  criterion: "Lineup is golden",
  evidence: "inferred",
  location: "lineup.ts",
  reason,
});
const fixed: ReviewFinding = {
  axis: "spec",
  title: "t",
  path: "a.ts",
  line: null,
  body: "b",
  severity: "optional",
  disposition: "fixed",
};
const failing: ModelCommand = {
  command: "cd x && npm test -- a.test.ts",
  exitCode: 1,
  error: true,
};
const passing: ModelCommand = { command: "npm test -- a.test.ts", exitCode: 0 };

test("a tested criterion with no red-run record is downgraded and the comment says why", () => {
  const { criteria } = assessReview({
    criteria: [tested({ redRun: undefined })],
  });
  assert.equal(criteria[0]!.evidence, "inferred");
  const lines = checkBeforeMergingLines({ criteria }).join("\n");
  assert.match(lines, /Downgraded from tested.*no recorded red run/);
});

test("a tested criterion with a complete red-run record stays tested", () => {
  const { criteria } = assessReview({ criteria: [tested()] });
  assert.equal(criteria[0]!.evidence, "tested");
});

test("a recorded red run that does not exit failing is downgraded", () => {
  const { criteria } = assessReview({
    criteria: [tested({ redRun: { ...redRun, exitCode: 0 } })],
  });
  assert.equal(criteria[0]!.evidence, "inferred");
});

test("the coordinator's command record decides when it exists", () => {
  const stays = assessReview(
    { criteria: [tested()] },
    { commands: [failing, passing] },
  );
  assert.equal(stays.criteria[0]!.evidence, "tested");
  for (const commands of [[], [passing], [failing], [passing, failing]]) {
    const { criteria } = assessReview({ criteria: [tested()] }, { commands });
    assert.equal(criteria[0]!.evidence, "inferred");
    assert.match(criteria[0]!.downgraded ?? "", /command record/);
  }
});

test("an inferred reason that names no barrier is flagged, one that names a barrier is not", () => {
  const bare = reviewOutcome({
    criteria: [inferred("no golden lineup test exists")],
  });
  assert.equal(bare.unnamedBarriers.length, 1);
  const named = reviewOutcome({
    criteria: [
      inferred("reachable only through the run, which no test harness builds"),
    ],
  });
  assert.equal(named.unnamedBarriers.length, 0);
  assert.match(
    checkBeforeMergingLines({
      criteria: [inferred("no golden lineup test exists")],
    }).join("\n"),
    /names no barrier/,
  );
});

test("0 fixes with every criterion inferred is flagged; a tested criterion or a fix clears it", () => {
  const all = [inferred("only reachable through the live API")];
  const flagged = reviewOutcome({ criteria: all });
  assert.equal(flagged.allInferred, true);
  assert.equal(flagged.held, false);
  assert.equal(reviewGateOf({ criteria: all }).allInferred, true);
  assert.match(
    checkBeforeMergingLines({ criteria: all }).join("\n"),
    /every criterion is inferred/,
  );
  assert.equal(
    reviewOutcome({ criteria: [...all, tested()] }).allInferred,
    false,
  );
  assert.equal(
    reviewOutcome({ criteria: all, findings: [fixed] }).allInferred,
    false,
  );
  assert.equal(reviewOutcome({}).allInferred, false);
});

test("no recorded test files over a diff with test files is flagged", () => {
  const read = assessReview(
    { criteria: [], testFilesRead: [] },
    { diffTestFiles: ["a.test.ts"] },
  );
  assert.equal(read.testFilesUnread, true);
  assert.equal(reviewGateOf(read).testFilesUnread, true);
  assert.match(
    checkBeforeMergingLines(read).join("\n"),
    /recorded no test files/,
  );
  assert.equal(
    assessReview(
      { testFilesRead: ["a.test.ts"] },
      { diffTestFiles: ["a.test.ts"] },
    ).testFilesUnread,
    false,
  );
  assert.equal(assessReview({}, { diffTestFiles: [] }).testFilesUnread, false);
  assert.equal(assessReview({}, {}).testFilesUnread, false);
});

test("the gate counts the new flags", () => {
  const { criteria } = assessReview({
    criteria: [tested({ redRun: undefined })],
  });
  const gate = reviewGateOf({ criteria });
  assert.equal(gate.downgradedTested, 1);
  assert.equal(gate.inferredDeferred, 1);
  assert.equal(gate.unnamedBarriers, 0);
});

test("the shape check reads a red run and the test files read", () => {
  const base = {
    criteria: [{ criterion: "c", evidence: "tested", location: "l", redRun }],
  };
  assert.equal(reviewFindingsError(base), undefined);
  assert.match(
    reviewFindingsError({
      criteria: [{ ...base.criteria[0], redRun: { command: "x" } }],
    }) ?? "",
    /redRun/,
  );
  assert.match(
    reviewFindingsError({ testFilesRead: "a" }) ?? "",
    /testFilesRead/,
  );
  const read = readReviewFindings({ ...base, testFilesRead: ["a.test.ts"] });
  assert.deepEqual(read.criteria[0]!.redRun, redRun);
  assert.deepEqual(read.testFilesRead, ["a.test.ts"]);
  assert.equal(readReviewFindings({}).testFilesRead, undefined);
});

test("isTestPath recognises test files", () => {
  for (const path of [
    "a.test.ts",
    "x/b.spec.mjs",
    "tests/c.py",
    "pkg/test_d.py",
    "e_test.go",
    "__tests__/f.js",
  ])
    assert.equal(isTestPath(path), true, path);
  for (const path of ["src/a.ts", "latest/readme.md"])
    assert.equal(isTestPath(path), false, path);
});
