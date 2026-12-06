import assert from "node:assert/strict";
import test from "node:test";
import { describeEndedRun as describeEndedRunInferred } from "./cli-output.ts";
import { exitCodeOf, readRunOutcome } from "./run-outcome-read.ts";

// The inferred signature of `describeEndedRun` requires `runId`, which the function omits when it is absent.
const describeEndedRun = describeEndedRunInferred as (input: {
  state: unknown;
  stateDirectory: string;
  options?: unknown;
  runId?: string;
}) => ReturnType<typeof describeEndedRunInferred>;

// The ended state of an implementation run whose result block was still invalid after the resume, with the model's
// commit kept on the local task branch (`published`: the remote already holds it).
function invalidResultSummary({
  head,
  published = false,
  legacy = false,
}: {
  head?: string;
  published?: boolean;
  legacy?: boolean;
}) {
  const state = {
    taskId: "dry-run",
    status: "needs-human",
    reasonKind: "invalid-result",
    reason:
      "The implementation phase's <factory-result> block was still invalid after the resume: Unexpected token",
    currentPhase: "finished",
    history: [
      {
        phase: "implementation",
        status: "invalid-result",
        modelWork: head ? { head } : undefined,
        evidence: [
          { path: "evidence/dry-run/implementation-attempt-001-a.json" },
          { path: "evidence/dry-run/implementation-attempt-001-b.json" },
        ],
      },
      {
        phase: "checks",
        status: "completed",
        evidence: [{ path: "evidence/dry-run/checks-attempt-001-c.json" }],
      },
    ],
    ...(published
      ? { publication: { branch: "factory/x", commit: head } }
      : {}),
    ...(legacy ? {} : { runRepository: { repositoryPath: "/run/repository" } }),
  };
  return describeEndedRun({
    state,
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
  });
}

test("an invalid-result end exits 3, names the phase, the error and the invalid phase's evidence, and prints the preserve command", () => {
  const head = "3".repeat(40);
  const summary = invalidResultSummary({ head });
  assert.equal(exitCodeOf(readRunOutcome(summary)), 3);
  assert.equal(summary.phase, "implementation");
  assert.match(
    summary.error!,
    /still invalid after the resume: Unexpected token/
  );
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/implementation-attempt-001-a.json",
    "/state/evidence/dry-run/implementation-attempt-001-b.json",
  ]);
  assert.equal(
    summary.preserveCommand,
    `git -C '/work/repo' fetch '/run/repository' '${head}' && git -C '/work/repo' branch 'factory/issue-37-saved-3333333' '${head}'`
  );
});

test("an invalid-result end prints no preserve command for a head the remote holds, or when the head did not move", () => {
  const head = "3".repeat(40);
  assert.equal(
    invalidResultSummary({ head, published: true }).preserveCommand,
    null
  );
  assert.equal(invalidResultSummary({}).preserveCommand, null);
});

test("an invalid-result end with no run repository on record prints no preserve command", () => {
  const summary = invalidResultSummary({ head: "3".repeat(40), legacy: true });
  assert.equal(summary.preserveCommand, null);
  assert.equal(summary.cleanupCommand, null);
});

// The ended state of a review whose result block was still invalid after the resume.
function unreadableReviewSummary({
  head,
  pullRequest = true,
}: {
  head?: string;
  pullRequest?: boolean;
}) {
  const reviewed = "3".repeat(40);
  const state = {
    taskId: "dry-run",
    status: head ? "needs-human" : "human-review",
    ...(head
      ? {
          reasonKind: "invalid-result",
          reason:
            "The review phase's <factory-result> block was still invalid after the resume: Unexpected token",
        }
      : {}),
    currentPhase: "finished",
    runRepository: { repositoryPath: "/run/repository" },
    unreadableReview: {
      error: "Unexpected token",
      comment: pullRequest ? { status: "posted" } : { status: "skipped" },
    },
    ...(pullRequest
      ? {
          publication: {
            branch: "factory/dry-run",
            commit: reviewed,
            pullRequest: { number: 7, draft: true },
          },
        }
      : {}),
    history: [
      {
        phase: "review",
        status: "invalid-result",
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: { error: "Unexpected token" },
        evidence: [
          { path: "evidence/dry-run/review-attempt-001-a.json" },
          { path: "evidence/dry-run/review-attempt-001-b.json" },
        ],
      },
    ],
  };
  return describeEndedRun({
    state,
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
  });
}

test("an unreadable review with a reviewer commit exits 3, names the review phase, the error and its evidence, and prints the preserve command", () => {
  const head = "5".repeat(40);
  const summary = unreadableReviewSummary({ head });
  assert.equal(exitCodeOf(readRunOutcome(summary)), 3);
  assert.equal(summary.phase, "review");
  assert.match(
    summary.error!,
    /review phase's <factory-result> block was still invalid after the resume: Unexpected token/
  );
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/review-attempt-001-a.json",
    "/state/evidence/dry-run/review-attempt-001-b.json",
  ]);
  assert.equal(
    summary.preserveCommand,
    `git -C '/work/repo' fetch '/run/repository' '${head}' && git -C '/work/repo' branch 'factory/issue-37-saved-5555555' '${head}'`
  );
  assert.equal(summary.note, null);
});

test("an unreadable review with no reviewer commit exits 0, carries the unreadable-review note and has nothing to preserve", () => {
  const summary = unreadableReviewSummary({});
  assert.equal(exitCodeOf(readRunOutcome(summary)), 0);
  assert.equal(summary.phase, "review");
  assert.match(
    summary.note!,
    /^review result unreadable; raw review posted on the PR; PR left draft\. Exit 0 here does not mean the PR is ready\.$/
  );
  assert.match(summary.error!, /Unexpected token/);
  assert.equal(summary.preserveCommand, null);
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/review-attempt-001-a.json",
    "/state/evidence/dry-run/review-attempt-001-b.json",
  ]);
});

test("the unreadable-review note says there is no PR when none exists, and no ordinary end carries a note", () => {
  assert.match(
    unreadableReviewSummary({ pullRequest: false }).note!,
    /review result unreadable; there is no PR/
  );
  assert.equal(invalidResultSummary({ head: "3".repeat(40) }).note, null);
});
