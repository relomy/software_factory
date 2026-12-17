import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCommand } from "./model-commands.ts";
import {
  reviewFindingsError,
  readReviewFindings,
  type ReviewCriterion,
  type ReviewFinding,
} from "./review-findings.ts";
import { assessReview, isTestPath } from "./review-evidence.ts";
import {
  checkBeforeMergingLines,
  reviewGateOf,
  reviewOutcome,
} from "./review-gate.ts";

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

const recorded = { commands: [failing, passing] };

test("a tested criterion with no red-run record is downgraded and the comment says why", () => {
  const { criteria } = assessReview(
    { criteria: [tested({ redRun: undefined })] },
    recorded,
  );
  assert.equal(criteria[0]!.evidence, "inferred");
  const lines = checkBeforeMergingLines({ criteria }).join("\n");
  assert.match(lines, /Downgraded from tested.*no recorded red run/);
});

test("a tested criterion with a complete red-run record stays tested", () => {
  const { criteria } = assessReview({ criteria: [tested()] }, recorded);
  assert.equal(criteria[0]!.evidence, "tested");
});

test("a recorded red run that does not exit failing is downgraded", () => {
  const { criteria } = assessReview(
    { criteria: [tested({ redRun: { ...redRun, exitCode: 0 } })] },
    recorded,
  );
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

test("an unavailable command record downgrades a self-reported tested criterion", () => {
  for (const evidence of [undefined, { commands: undefined }]) {
    const { criteria } = assessReview({ criteria: [tested()] }, evidence);
    assert.equal(criteria[0]!.evidence, "inferred");
    assert.equal(criteria[0]!.downgraded, "command record unavailable");
  }
});

const downgradedBy = (commands: ModelCommand[], command = redRun.command) =>
  assessReview(
    { criteria: [tested({ redRun: { ...redRun, command } })] },
    { commands },
  ).criteria[0]!.evidence === "inferred";
const run = (command: string, exitCode: number): ModelCommand => ({
  command,
  exitCode,
});

test("a failing run only counts when the same command, not a chained one, fails and later passes", () => {
  // A failure made by a chained `false &&` is not a failing run of the test.
  assert.equal(
    downgradedBy([
      run("false && npm test -- a.test.ts", 1),
      run("npm test -- a.test.ts", 0),
    ]),
    true,
  );
  for (const chained of [
    "true; npm test -- a.test.ts",
    "echo x || npm test -- a.test.ts",
    "npm test -- a.test.ts | tail",
    "cd repo && true && npm test -- a.test.ts",
  ])
    assert.equal(
      downgradedBy([run(chained, 1), run("npm test -- a.test.ts", 0)]),
      true,
      chained,
    );
  // Another test file failing is not this one failing.
  assert.equal(
    downgradedBy([
      run("npm test -- missing.test.ts", 1),
      run("npm test -- a.test.ts", 0),
    ]),
    true,
  );
  // A bare `npm test` is not `npm test -- other`.
  assert.equal(
    downgradedBy(
      [run("npm test -- other", 1), run("npm test -- other", 0)],
      "npm test",
    ),
    true,
  );
  // A leading `cd <dir> &&` and surrounding whitespace do not matter.
  assert.equal(
    downgradedBy([
      run("cd repo && npm test -- a.test.ts", 1),
      run("  npm test -- a.test.ts \n", 0),
    ]),
    false,
  );
  // A redirect does not change the exit code, so it does not make a command compound.
  assert.equal(
    downgradedBy([
      run("cd x && npm test -- a.test.ts 2>&1", 1),
      run("npm test -- a.test.ts 2>&1", 0),
      run("npm test -- a.test.ts > out.log", 0),
    ]),
    false,
  );
  // `;` on both sides: the exit code is the last command's, so neither side is a run of the test.
  assert.equal(
    downgradedBy(
      [
        run("npm test -- a.test.ts; true", 1),
        run("npm test -- a.test.ts; true", 0),
      ],
      "npm test -- a.test.ts; true",
    ),
    true,
  );
  // The pass has to come after the failure.
  assert.equal(
    downgradedBy([
      run("npm test -- a.test.ts", 0),
      run("npm test -- a.test.ts", 1),
    ]),
    true,
  );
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
  assert.equal(read.testFileCheck, "unread");
  assert.equal(reviewGateOf(read).testFileCheck, "unread");
  assert.match(
    checkBeforeMergingLines(read).join("\n"),
    /recorded no test files/,
  );
  assert.equal(
    assessReview(
      { testFilesRead: ["a.test.ts"] },
      { diffTestFiles: ["a.test.ts"] },
    ).testFileCheck,
    "read",
  );
  assert.equal(assessReview({}, { diffTestFiles: [] }).testFileCheck, "read");
  assert.equal(assessReview({}, {}).testFileCheck, "unlisted");
});

test("a diff whose test files cannot be listed shows a note instead of a silent pass", () => {
  const unlisted = assessReview({ criteria: [] }, { diffTestFiles: undefined });
  assert.equal(unlisted.testFileCheck, "unlisted");
  assert.equal(reviewGateOf(unlisted).testFileCheck, "unlisted");
  assert.match(
    checkBeforeMergingLines(unlisted).join("\n"),
    /Not checked: could not list the diff's test files/,
  );
  const listed = assessReview({}, { diffTestFiles: [] });
  assert.equal(reviewGateOf(listed).testFileCheck, "read");
  assert.doesNotMatch(
    checkBeforeMergingLines(listed).join("\n"),
    /could not list/,
  );
});

test("the gate counts the new flags", () => {
  const { criteria } = assessReview(
    { criteria: [tested({ redRun: undefined })] },
    recorded,
  );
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

test("a review the coordinator never assessed carries no test-file check, and its comment says nothing of one", () => {
  assert.equal(reviewOutcome({ criteria: [] }).testFileCheck, undefined);
  assert.doesNotMatch(
    checkBeforeMergingLines({ criteria: [] }).join("\n"),
    /test files/,
  );
  assert.equal(
    reviewOutcome({
      testFileCheck: "stale" as never,
    }).testFileCheck,
    undefined,
  );
});

test("the downgraded, unnamed-barrier and plain deferred criteria are disjoint and together hold every inferred one", () => {
  const downgraded = { ...inferred("a"), criterion: "d", downgraded: "why" };
  const unnamed = { ...inferred("there is no test for it"), criterion: "u" };
  const plain = {
    ...inferred("only reachable through the API"),
    criterion: "p",
  };
  const outcome = reviewOutcome({ criteria: [downgraded, unnamed, plain] });
  assert.deepEqual(outcome.downgradedCriteria, [downgraded]);
  assert.deepEqual(outcome.unnamedBarriers, [unnamed]);
  assert.deepEqual(outcome.plainDeferredCriteria, [plain]);
  assert.equal(outcome.deferredCriteria.length, 3);
});
