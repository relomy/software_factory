// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
// The review gate through `--review-pr` (a pull request the run did not create): the same rule as an implement run's
// review. A held review ends needs-human with the pull request a draft, converting a ready one back; a clean one is
// marked ready. Fake reviewer results through the run entry point; the fake tracker records what the operator would see.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  assertReviewedRun,
  coordinatorIdentity,
  environment,
  fakeTracker,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import type { ReviewContext } from "./pr-review-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";

const unresolved = {
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "unresolved",
  reason: "Needs a decision on the key",
};

async function review(
  reviewed: Record<string, unknown>,
  options: { draft?: boolean; factoryOwned?: boolean } = {},
) {
  const events: unknown[] = [];
  const comments: string[] = [];
  let ended: Awaited<ReturnType<typeof runTask>> | undefined;
  await environment(async ({ work, prHead, comparisonFor, stateDirectory }) => {
    const runner = {
      async run(phase: string, context: ReviewContext) {
        if (phase === "checks") return { result: "passed" };
        await (context as PhaseContext).captureEvidence!({
          modelCommands: {
            provider: "claude",
            commands: [
              { command: "npm test", exitCode: 1, error: true },
              { command: "npm test", exitCode: 0 },
            ],
          },
        });
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: context.currentHead,
          ...reviewed,
        };
      },
    };
    ended = await runTask(task, runner, stateDirectory, {
      coordinatorIdentity,
      reviewPullRequest: {
        ...pullRequest(prHead, comparisonFor()),
        ...options,
      },
      publication: {
        git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
        tracker: fakeTracker(events, comments),
      },
    });
  });
  const state = ended!;
  assertReviewedRun(state);
  return { state, events, comments };
}

test("--review-pr: an unresolved required finding on a draft pull request keeps it draft and lists the finding", async () => {
  const { state, events, comments } = await review({
    summary: "One problem left",
    findings: [unresolved],
    criteria: [],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.deepEqual(events, ["comment"]);
  assert.equal(state.publication.pullRequest.draft, true);
  assert.match(comments[0]!, /The pull request stays a draft/);
  assert.match(comments[0]!, /Dedup is missing \(src\/a\.ts:12\)/);
});

test("--review-pr: an unresolved finding on an already-ready pull request converts it back to a draft before the comment", async () => {
  const { state, events, comments } = await review(
    { findings: [unresolved], criteria: [] },
    { draft: false },
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.deepEqual(events, ["draft", "comment"]);
  assert.equal(state.publication.pullRequest.draft, true);
  assert.match(comments[0]!, /The pull request stays a draft/);
});

test("--review-pr: a held review of a pull request the factory does not own leaves it as it was and says so", async () => {
  const { state, events, comments } = await review(
    { findings: [unresolved], criteria: [] },
    { draft: false, factoryOwned: false },
  );
  assert.equal(state.status, "needs-human");
  assert.deepEqual(events, ["comment"]);
  assert.doesNotMatch(comments[0]!, /stays a draft/);
  assert.match(comments[0]!, /does not own this pull request/);
});

test("--review-pr: a clean review marks the pull request ready", async () => {
  const { state, events, comments } = await review({
    findings: [],
    criteria: [
      {
        criterion: "Posts one",
        evidence: "tested",
        location: "a.test.ts",
        redRun: { command: "npm test", exitCode: 1, reverted: "the guard" },
      },
    ],
  });
  assert.equal(state.status, "human-review");
  assert.deepEqual(events, ["comment", "ready"]);
  // The fixture has no run repository to list the diff from, so the comment says that and nothing else.
  assert.doesNotMatch(comments[0]!, /Downgraded/);
  assert.deepEqual(comments[0]!.match(/^- Flagged.*$/gmu), [
    "- Flagged: the review returned no audit.",
  ]);
  assert.match(
    comments[0]!,
    /Not checked: could not list the diff's test files/,
  );
});

test("--review-pr: an inferred criterion with a reason is ready and listed as deferred", async () => {
  const { state, events, comments } = await review({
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
  assert.deepEqual(events, ["comment", "ready"]);
  assert.match(comments[0]!, /Deferred \(inferred\): Posts after 15 minutes/);
  assert.match(comments[0]!, /scheduler clock/);
});

test("--review-pr: a declined optional finding is ready and listed as declined", async () => {
  const { state, events, comments } = await review({
    findings: [
      {
        ...unresolved,
        severity: "optional",
        disposition: "declined",
        reason: "Not worth the churn",
      },
    ],
    criteria: [],
  });
  assert.equal(state.status, "human-review");
  assert.deepEqual(events, ["comment", "ready"]);
  assert.match(comments[0]!, /Declined \(optional, spec\): Dedup is missing/);
  assert.match(comments[0]!, /Not worth the churn/);
});
