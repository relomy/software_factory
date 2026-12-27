// A reviewer corrects a wrong PR-body claim in the three body fields whether or not its review changed the branch.
// Fake tracker and fake reviewer results through `runTask`; never GitHub.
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
  reviewPrText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { editAt } from "./final-review-calls-fixture.ts";
import { reviewPrBody, prTextBody } from "./pull-request-text-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import * as prReview from "./pr-review-fixture.ts";
import { reviewOutcome } from "./review-gate.ts";

async function unchangedHead(body: Record<string, unknown>) {
  const events: TrackerEvent[] = [];
  let state: Awaited<ReturnType<typeof runTask>> | undefined;
  let remoteHead = "";
  let implemented = "";
  await environment(async ({ remote, work, stateDirectory }) => {
    implemented = await commit(work, "two\n");
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: implemented,
          ...body,
        };
      },
    };
    state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    remoteHead = git(remote, "rev-parse", "refs/heads/factory/issue-9");
  });
  return { state: state!, events, remoteHead, implemented };
}

test("an unchanged head with all three body fields edits the PR once and pushes nothing", async () => {
  const { state, events, remoteHead, implemented } =
    await unchangedHead(reviewPrText);
  assert.equal(state.status, "human-review");
  assert.equal(remoteHead, implemented);
  const edits = events.filter((event) => event[0] === "edit");
  assert.equal(edits.length, 1);
  const edit = editAt(
    events,
    events.findIndex((event) => event[0] === "edit"),
  );
  assert.ok(edit.body.startsWith(reviewPrBody));
  assert.match(edit.body, /Head: /u);
  assert.ok(edit.body.startsWith(String(state.prBody).trimEnd()));
  assert.notEqual(state.prBody, prTextBody);
});

test("an unchanged head with a body equal to the current one edits nothing", async () => {
  const { state, events } = await unchangedHead({
    prSummary: prText.prSummary,
    prEvidence: prText.prEvidence,
    prMergeDanger: prText.prMergeDanger,
  });
  assert.equal(state.status, "human-review");
  assert.equal(events.filter((event) => event[0] === "edit").length, 0);
});

test("a corrected body on a PR the factory does not own edits nothing and the comment says so", async () => {
  const events: unknown[] = [];
  const comments: string[] = [];
  let state: Awaited<ReturnType<typeof runTask>> | undefined;
  await prReview.environment(
    async ({ work, prHead, comparisonFor, stateDirectory }) => {
      const runner = {
        async run(phase: string, context: prReview.ReviewContext) {
          if (phase === "checks") return { result: "passed" };
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: context.currentHead,
            ...reviewPrText,
          };
        },
      };
      state = await runTask(task, runner, stateDirectory, {
        coordinatorIdentity: prReview.coordinatorIdentity,
        reviewPullRequest: {
          ...prReview.pullRequest(prHead, comparisonFor()),
          factoryOwned: false,
        },
        publication: {
          git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
          tracker: prReview.fakeTracker(events, comments),
        },
      });
    },
  );
  assert.ok(state);
  assert.equal(
    events.some((event) => Array.isArray(event) && event[0] === "edit"),
    false,
  );
  assert.match(comments[0]!, /the corrected body was not applied/u);
});

test("a wrong body claim alone, once corrected, does not hold the review", () => {
  const result = {
    findings: [
      {
        axis: "spec",
        title: "Body says 11 advisories, actual 13",
        path: "src/a.ts",
        line: 1,
        body: "The body's count is wrong.",
        severity: "required",
        disposition: "fixed",
        reason: "Corrected in prSummary",
      },
    ],
    criteria: [
      {
        criterion: "The body's advisory count is right",
        evidence: "inferred",
        location: "src/a.ts",
        reason: "Counted 13 and corrected the body",
      },
    ],
    auditFlags: [],
  };
  assert.equal(reviewOutcome(result as never).held, false);
});
