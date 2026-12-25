import assert from "node:assert/strict";
import test from "node:test";
import {
  clearReview,
  readReview,
  readKeptScreenshots,
  recordReview,
  recordKeptScreenshots,
  type SavedReviewState,
} from "./saved-review.ts";

const finding = {
  path: "a.ts",
  severity: "required",
  disposition: "fixed",
} as never;

test("a record with no structured result reads as not saved, with empty defaults", () => {
  const state: SavedReviewState = {};
  recordReview(state, { summary: "s", details: "d" });
  assert.equal(state.reviewSummary, "s");
  assert.equal(state.reviewDetails, "d");
  const read = readReview(state);
  assert.equal(read.saved, false);
  assert.deepEqual(read.findings, []);
  assert.deepEqual(read.criteria, []);
  assert.deepEqual(read.auditFlags, []);
  assert.equal(read.testFileCheck, undefined);
  assert.equal(read.prReview, false);
});

test("a saved result reads back with its findings, flags, gate check and pull request mark", () => {
  const state: SavedReviewState = {};
  recordReview(
    state,
    {},
    {
      findings: [finding],
      criteria: [],
      testFileCheck: "read",
      prReview: true,
    },
  );
  const read = readReview(state);
  assert.equal(read.saved, true);
  assert.deepEqual(read.findings, [finding]);
  assert.equal(read.testFileCheck, "read");
  assert.equal(read.prReview, true);
  assert.equal(state.reviewSummary, null);
  assert.deepEqual(state.reviewAuditFlags, []);
});

const audit = {
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun: [],
};
const auditFlag = { kind: "missing", line: "- No audit." } as const;

test("clearing removes every field the review wrote", () => {
  const state: SavedReviewState = {};
  recordReview(
    state,
    { summary: "s", details: "d" },
    {
      findings: [finding],
      criteria: [],
      audit,
      auditFlags: [auditFlag],
      prReview: true,
      screenshotEvidence: { rung: "isolated-render" },
    },
  );
  assert.deepEqual(Object.keys(state).sort(), [
    "reviewAudit",
    "reviewAuditFlags",
    "reviewCriteria",
    "reviewDetails",
    "reviewFindings",
    "reviewGate",
    "reviewPrReview",
    "reviewScreenshotEvidence",
    "reviewSummary",
  ]);
  clearReview(state);
  assert.deepEqual(state, {});
});

test("a recorded audit is saved whole and its flags read back", () => {
  const state: SavedReviewState = {};
  recordReview(state, {}, { findings: [], audit, auditFlags: [auditFlag] });
  assert.deepEqual(state.reviewAudit, audit);
  assert.deepEqual(readReview(state).auditFlags, [auditFlag]);
});

test("a result with no audit leaves the saved audit unset", () => {
  const state: SavedReviewState = {};
  recordReview(state, {}, { findings: [] });
  assert.equal("reviewAudit" in state, false);
});

test("the gate reads back as recorded, with the repair count", () => {
  const state: SavedReviewState = {};
  recordReview(state, {}, { findings: [finding], testFileCheck: "read" }, 2);
  const { gate } = readReview(state);
  assert.equal(gate?.held, false);
  assert.equal(gate?.testFileCheck, "read");
  assert.equal(gate?.repairs, 2);
});

test("a record with no gate reads the gate as null", () => {
  assert.equal(readReview({}).gate, null);
  assert.equal(readReview({ reviewFindings: [] }).gate, null);
});

test("a record saved with findings only reads criteria and flags as empty", () => {
  const read = readReview({ reviewFindings: [finding] });
  assert.equal(read.saved, true);
  assert.deepEqual(read.criteria, []);
  assert.deepEqual(read.auditFlags, []);
});

test("the narrative reads back as saved, and as null for a record without it", () => {
  const state: SavedReviewState = {};
  recordReview(state, { summary: "s", details: "d" });
  const read = readReview(state);
  assert.equal(read.summary, "s");
  assert.equal(read.details, "d");
  assert.equal(readReview({}).summary, null);
  assert.equal(readReview({}).details, null);
});

test("the screenshot evidence is saved as reported, read back, and cleared with the review", () => {
  const state: SavedReviewState = {};
  const evidence = { rung: "stated-gap", reason: "no browser" } as never;
  recordReview(state, {}, { findings: [], screenshotEvidence: evidence });
  assert.deepEqual(state.reviewScreenshotEvidence, evidence);
  assert.deepEqual(readReview(state).screenshotEvidence, evidence);
  clearReview(state);
  assert.equal("reviewScreenshotEvidence" in state, false);
});

test("a result with no screenshot evidence leaves it unset and reads it as undefined", () => {
  const state: SavedReviewState = {};
  recordReview(state, {}, { findings: [] });
  assert.equal("reviewScreenshotEvidence" in state, false);
  assert.equal(readReview(state).screenshotEvidence, undefined);
  assert.equal(readReview({}).screenshotEvidence, undefined);
});

test("a review retry starts from a state with every review field set, and none survives", () => {
  // `Required` makes a field added to SavedReviewState fail typecheck here until it is set, so clearReview must clear it.
  const state: Required<SavedReviewState> = {
    reviewSummary: "s",
    reviewDetails: "d",
    reviewFindings: [],
    reviewCriteria: [],
    reviewGate: null,
    reviewAudit: null,
    reviewAuditFlags: [],
    reviewPrReview: true,
    reviewScreenshotEvidence: null,
    standardsReview: {},
    reviewFixedPaths: ["a.ts"],
    reviewFixChecksNote: "n",
    reviewCommentPosted: true,
    reviewCommentId: 1,
    reviewScreenshots: [{ name: "a", path: "/a" }],
    reviewScreenshotsCommit: "abc",
    unmetVisualEvidenceNote: "u",
    reviewBeforeNote: "b",
  };
  clearReview(state);
  assert.deepEqual(Object.keys(state), []);
});

test("screenshots are recorded with their commit, resolved against the state directory, and read back", () => {
  const state: SavedReviewState = {};
  recordKeptScreenshots(
    state,
    {
      screenshots: [{ name: "a.png", path: "shots/a.png" }],
      codeCommit: "abc",
      unmetNote: "missing",
      beforeNote: "no base",
    },
    "/state",
  );
  assert.deepEqual(readKeptScreenshots(state), {
    screenshots: [{ name: "a.png", path: "/state/shots/a.png" }],
    screenshotsCommit: "abc",
    unmetNote: "missing",
    beforeNote: "no base",
  });
});

test("screenshots without a commit are not recorded, and notes are recorded only when present", () => {
  const state: SavedReviewState = {};
  recordKeptScreenshots(
    state,
    { screenshots: [{ name: "a.png", path: "a.png" }] },
    "/state",
  );
  assert.deepEqual(Object.keys(state), []);
  recordKeptScreenshots(state, undefined, "/state");
  assert.deepEqual(Object.keys(state), []);
});

test("a saved run with none of the screenshot fields reads as empty", () => {
  assert.deepEqual(readKeptScreenshots({}), {
    screenshots: [],
    screenshotsCommit: undefined,
    unmetNote: undefined,
    beforeNote: undefined,
  });
});
