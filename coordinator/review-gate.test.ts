// The review gate: a reviewer's structured findings and criteria decide whether the pull request is marked ready.
// Fake reviewer results through the run entry point; the fake tracker records what the operator would see.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt } from "./final-review-calls-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { resultShapeError } from "./result-shape.ts";
import {
  invalidReview,
  MODES,
  reviewerHead,
  run as runUnreadable,
} from "./unreadable-review-fixture.ts";

const finding = {
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "unresolved",
  reason: "Needs a decision on the key",
};
const covered = {
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts: posts one comment",
  redRun: {
    command: "npm test -- a.test.ts",
    exitCode: 1,
    reverted: "reverted src/a.ts to the base",
  },
};

// The review session's own record of `covered`'s red run, then its pass.
const sessionCommands = {
  provider: "claude" as const,
  commands: [
    { command: "npm test -- a.test.ts", exitCode: 1, error: true },
    { command: "npm test -- a.test.ts", exitCode: 0 },
  ],
};

async function run(review: Record<string, unknown>): Promise<{
  state: Awaited<ReturnType<typeof runTask>>;
  events: string[];
  comment: string;
}> {
  let result: Awaited<ReturnType<typeof runTask>> | undefined;
  let names: string[] = [];
  let comment = "";
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        await context.captureEvidence!({ modelCommands: sessionCommands });
        return { result: "reviewed", head: context.currentHead, ...review };
      },
    };
    result = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    names = events.map((event) => (Array.isArray(event) ? event[0] : event));
    const at = names.indexOf("comment");
    if (at >= 0) comment = commentAt(events, at).body;
  });
  return { state: result!, events: names, comment };
}

test("a clean review marks the pull request ready and says there is nothing to check", async () => {
  const { state, events, comment } = await run({
    summary: "All good",
    findings: [],
    criteria: [covered],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Check before merging/);
  // The fixture has no run repository to list the diff from, so the comment says that and nothing else.
  assert.doesNotMatch(comment, /Downgraded/);
  assert.deepEqual(comment.match(/^- Flagged.*$/gmu), [
    "- Flagged: the review returned no audit.",
  ]);
  assert.match(comment, /Not checked: could not list the diff's test files/);
});

test("a reviewed result without findings or criteria still records zero counts and no hold", async () => {
  for (const review of [
    { summary: "Fine" },
    { summary: "Fine", findings: [], criteria: [] },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run uses its own environment.
    const { state } = await run(review);
    assert.equal(state.status, "human-review");
    assert.deepEqual(state.reviewGate, {
      findings: 0,
      fixed: 0,
      requiredUnresolved: 0,
      optionalDeclined: 0,
      inferredDeferred: 0,
      downgradedTested: 0,
      unnamedBarriers: 0,
      allInferred: false,
      testFileCheck: "unlisted",
      auditMissing: 1,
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
  }
});

test("the gate counts the findings the review submitted and the ones it fixed", async () => {
  const optional = { ...finding, severity: "optional" };
  const fixed = { ...finding, disposition: "fixed" };
  const { state } = await run({
    summary: "Mixed",
    findings: [fixed, { ...fixed, title: "Other" }, optional, finding],
    criteria: [],
  });
  assert.deepEqual(state.reviewGate, {
    findings: 4,
    fixed: 2,
    requiredUnresolved: 1,
    optionalDeclined: 0,
    inferredDeferred: 0,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    auditMissing: 1,
    auditUnrecordedCommands: 0,
    auditUnchecked: 0,
    auditEmptyTables: 0,
    auditRefutedClaims: 0,
    auditUnresolvedDefects: 0,
    auditCouldNotRun: 0,
    auditRowsWithoutEvidence: 0,
    auditNoRedEvidence: 0,
    repairs: 0,
    held: true,
  });
});

test("an unresolved required finding keeps the pull request draft and ends needs-human", async () => {
  const { state, events, comment } = await run({
    summary: "One problem left",
    findings: [finding],
    criteria: [covered],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.ok(events.includes("comment"));
  assert.match(comment, /Dedup is missing/);
  assert.match(comment, /src\/a\.ts:12/);
  assert.deepEqual(state.reviewGate, {
    findings: 1,
    fixed: 0,
    requiredUnresolved: 1,
    optionalDeclined: 0,
    inferredDeferred: 0,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    auditMissing: 1,
    auditUnrecordedCommands: 0,
    auditUnchecked: 0,
    auditEmptyTables: 0,
    auditRefutedClaims: 0,
    auditUnresolvedDefects: 0,
    auditCouldNotRun: 0,
    auditRowsWithoutEvidence: 0,
    auditNoRedEvidence: 0,
    repairs: 0,
    held: true,
  });
});

test("a missing criterion holds the pull request like an unresolved finding", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Refuses duplicates",
        evidence: "missing",
        location: "none",
        reason: "No test or code handles duplicates",
      },
    ],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.match(comment, /Refuses duplicates/);
});

test("an inferred criterion with a reason is ready and shown as deferred", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Posts after 15 minutes",
        evidence: "inferred",
        location: "src/a.ts:48",
        reason: "Only reachable through the scheduler clock",
      },
    ],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Posts after 15 minutes/);
  assert.match(comment, /scheduler clock/);
  assert.equal(
    (state.reviewGate as { inferredDeferred: number }).inferredDeferred,
    1,
  );
});

test("a declined optional finding is ready and shown as declined with its reason", async () => {
  const { state, events, comment } = await run({
    findings: [
      {
        ...finding,
        severity: "optional",
        disposition: "declined",
        reason: "Not worth the churn",
      },
    ],
    criteria: [],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Not worth the churn/);
});

test("a required finding marked declined is invalid after the resume: the run ends failed invalid-result and nothing is marked ready", async () => {
  const declined = { ...finding, disposition: "declined" };
  const result = { result: "reviewed", findings: [declined], criteria: [] };
  const rejection = resultShapeError("review", result);
  assert.match(String(rejection), /is required, so it cannot be declined/);
  const { state, saved, fake } = await runUnreadable(
    MODES["implementation run with writers"],
    invalidReview(reviewerHead, [JSON.stringify(result)], rejection),
  );
  assert.equal(state?.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.ok(!fake.calls.includes("ready"));
  assert.ok(!fake.calls.includes("update"));
});
