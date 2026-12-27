// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
// A factory PR-head run: it starts from the pull request's current head, goes through the review sequence, announces a
// final-check failure without claiming draft, and refuses to run without writers or beside another start mode.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import {
  assertReviewedRun,
  commit,
  coordinatorIdentity,
  environment,
  fakeTracker,
  prText,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import type { ReviewComment, ReviewContext } from "./pr-review-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

for (const provider of ["codex", "claude"])
  test(`${provider}: a factory PR-head run starts from the pull request's current head and goes through the review sequence`, () =>
    environment(
      async ({ remote, work, prHead, comparisonFor, stateDirectory }) => {
        const phases: string[] = [];
        let reviewed: string | undefined;
        const events: (string | [string, unknown])[] = [];
        const runner = {
          async run(phase: string, context: ReviewContext) {
            phases.push(phase);
            if (phase === "checks") return { result: "passed" };
            assert.equal(phase, "review");
            assert.equal(context.currentHead, prHead);
            assert.equal(context.startingCommit, prHead);
            assert.equal(
              context.pullRequest.body,
              pullRequest(prHead, comparisonFor()).body,
            );
            await writeFile(join(work, "f.txt"), "three\n");
            git(work, "commit", "-q", "-am", "three");
            reviewed = git(work, "rev-parse", "HEAD");
            return {
              result: "reviewed",
              reviewedHead: context.currentHead,
              head: reviewed,
              summary: "Tightened",
              ...prText,
            };
          },
        };
        const state = await selectedTask(
          provider,
          task,
          runner,
          stateDirectory,
          {
            coordinatorIdentity,
            reviewPullRequest: pullRequest(prHead, comparisonFor()),
            publication: {
              git: directPushPublisher({
                secrets: () => [],
                repositoryPath: work,
              }),
              tracker: fakeTracker(events),
            },
          },
        );
        assertReviewedRun(state);
        assert.deepEqual(phases, ["checks", "review", "checks"]);
        assert.equal(state.status, "human-review");
        assert.equal(state.startingCommit, prHead);
        assert.equal(state.pullRequestReview.number, 7);
        // The reviewer's stray prTitle must not become the run's title.
        assert.equal(state.prTitle, undefined);
        assert.equal(
          git(remote, "rev-parse", "refs/heads/factory/original"),
          reviewed,
        );
        assert.deepEqual(
          events.map((event) => (Array.isArray(event) ? event[0] : event)),
          ["edit", "comment", "ready"],
        );
        assert.equal(state.pullRequestReview.factoryOwned, true);
        assert.equal(state.publication.pullRequest.number, 7);
      },
    ));

for (const provider of ["codex", "claude"])
  test(`${provider}: a final-check failure on an already-ready pull request is announced without claiming draft and leaves it ready`, () =>
    environment(async ({ work, prHead, comparisonFor, stateDirectory }) => {
      const events: (string | [string, ReviewComment])[] = [];
      const commitText = (text: string) =>
        commit(work, "f.txt", text, text.trim());
      const tracker = {
        ...fakeTracker(events),
        async postReviewComment(args: ReviewComment) {
          events.push(["comment", args]);
          return { id: 1 };
        },
      };
      let fixes = 0;
      const runner = {
        async run(phase: string, context: ReviewContext) {
          if (phase === "checks")
            return context.head === prHead
              ? { result: "passed" }
              : { result: "failed", findings: ["broken"] };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commitText(`fix${++fixes}\n`),
            };
          return {
            result: "reviewed",
            head: await commitText("three\n"),
            ...prText,
            reviewedHead: context.currentHead,
          };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: {
          ...pullRequest(prHead, comparisonFor()),
          draft: false,
        },
        publication: {
          git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
          tracker,
        },
      });
      assertReviewedRun(state);
      assert.equal(state.status, "checks-failed");
      assert.equal(state.publication.pullRequest.draft, false);
      assert.deepEqual(
        events.map((event) => event[0] ?? event),
        ["comment"],
      );
      assert.ok(Array.isArray(events[0]));
      const { body } = events[0][1];
      assert.match(body, /did not pass after review/);
      assert.doesNotMatch(body, /draft/i);
    }));

test("a PR-head run requires writers and cannot combine with other start modes", () =>
  environment(async ({ prHead, comparisonFor, stateDirectory }) => {
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead, comparisonFor()),
      }),
      /publication/,
    );
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead, comparisonFor()),
        startFromMain: { repositoryPath: "." },
        // @ts-expect-error TS2741: publication without a git publisher, on purpose
        publication: {},
      }),
      /cannot be combined/,
    );
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: {
          ...pullRequest(prHead, comparisonFor()),
          // @ts-expect-error TS2322: a pull request without a review comparison, on purpose
          comparison: undefined,
        },
        // @ts-expect-error TS2741: publication without a git publisher, on purpose
        publication: {},
      }),
      /review comparison/,
    );
  }));
