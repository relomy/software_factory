// Final checks that keep failing after review: the run ends checks-failed with a notice on the draft PR and the remote
// unchanged, a failed notice is recorded, and a question during correction or checks ends needs-human. Fake tracker;
// never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  coordinatorIdentity,
  environment,
  fakeTracker,
  options,
  prText,
  reviewPrText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt } from "./final-review-calls-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { fields } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// A runner whose implementation passes, whose reviewer commits, and whose final checks never pass.
function persistentFinalFailure(work: string, implemented: string) {
  let n = 0;
  return {
    async run(phase: string, context: PhaseContext) {
      if (context.baseline) return { result: "passed" };
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "review")
        return {
          result: "reviewed",
          head: await commit(work, "three\n"),
          ...reviewPrText,
          reviewedHead: context.currentHead,
        };
      if (phase === "correction")
        return {
          result: "implemented",
          head: await commit(work, `fix${++n}\n`),
        };
      return context.head === implemented
        ? { result: "passed" }
        : { result: "failed", findings: ["still broken"] };
    },
  };
}

const publishedReport = {
  repo: "owner/repo",
  issue: 9,
  reporter: {
    async publish() {
      return { status: "published", commentId: 42 };
    },
  },
};

const eventNames = (events: TrackerEvent[]) =>
  events.map((event) => (Array.isArray(event) ? event[0] : event));

test("persistent final-check failure is reported, leaves the PR draft, and does not update the remote", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, fakeTracker(events), publishedReport),
    );
    assert.equal(state.status, "checks-failed");
    assert.deepEqual(state.findings, ["still broken"]);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented,
    );
    assert.deepEqual(eventNames(events), ["create-draft", "comment"]);
    const failureComment = commentAt(events, 1);
    assert.match(
      failureComment.marker,
      /software-factory-checks-failed:issue-9/,
    );
    assert.match(
      failureComment.body,
      /final checks did not pass after review/i,
    );
    assert.match(failureComment.body, /stays draft/);
    assert.match(
      failureComment.body,
      /https:\/\/github\.com\/owner\/repo\/issues\/9#issuecomment-42/,
    );
    assert.equal(state.correctionCycles, 2);
  }));

test("a failed notice write leaves the outcome, the report and the remote unchanged and is recorded", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const tracker = {
      ...fakeTracker([]),
      async postReviewComment() {
        throw new Error("gh: HTTP 502");
      },
    };
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, tracker, publishedReport),
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "final-checks");
    assert.equal(fields(state.report, "report").status, "published");
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented,
    );
    assert.deepEqual(
      state.events
        .filter((event) => event.type === "final-checks-notice-failed")
        .map((event) => event.error),
      ["gh: HTTP 502"],
    );
  }));

test("without a published report URL the notice points at the report target", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, fakeTracker(events), {
        repo: "owner/repo",
        issue: 9,
        reporter: {
          async publish() {
            throw new Error("report write failed");
          },
        },
      }),
    );
    assert.equal(fields(state.report, "report").status, "failed");
    const { body } = commentAt(events, 1);
    assert.match(body, /owner\/repo#9/);
    assert.doesNotMatch(body, /issuecomment/);
  }));

test("a reviewer commit under --no-writers that fails final checks ends checks-failed with no writer involved", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: work },
        report: { local: true },
        writerIdentity: { mode: "none" },
      },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "final-checks");
    assert.equal(fields(state.report, "report").status, "not-published");
    assert.equal(
      state.events.some((event) => event.type === "final-checks-notice-failed"),
      false,
    );
  }));

test("a correction question during final checks ends needs-human with no failure notice", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const failing = persistentFinalFailure(work, implemented);
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "correction")
          return { result: "question", questions: ["which one?"] };
        return failing.run(phase, context);
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events), publishedReport),
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.reasonKind, "question");
    assert.deepEqual(eventNames(events), ["create-draft"]);
  }));

test("a checks question on the reviewer's head is refused as malformed, and the run fails", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const failing = persistentFinalFailure(work, implemented);
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "checks" && context.head !== implemented)
          return { result: "question", questions: ["which checks?"] };
        return failing.run(phase, context);
      },
    };
    await assert.rejects(
      runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events), publishedReport),
      ),
      { message: "Unsupported checks result: question" },
    );
  }));

test("a reviewer commit that changes workflow files ends failed before the final checks", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    let reviewerHead = "";
    const checkedHeads: string[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (context.baseline) return { result: "passed" };
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "review") {
          await mkdir(join(work, ".github", "workflows"), { recursive: true });
          await writeFile(
            join(work, ".github", "workflows", "ci.yml"),
            "name: ci\n",
          );
          git(work, "add", "-f", ".github/workflows/ci.yml");
          git(work, "commit", "-q", "-m", "reviewer workflow");
          reviewerHead = git(work, "rev-parse", "HEAD");
          return {
            result: "reviewed",
            head: reviewerHead,
            ...reviewPrText,
            reviewedHead: context.currentHead,
          };
        }
        checkedHeads.push(String(context.head));
        return { result: "passed" };
      },
    };
    await assert.rejects(
      runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker([]), publishedReport),
      ),
      /workflow-files-need-human/u,
    );
    assert.notEqual(reviewerHead, "");
    assert.equal(checkedHeads.includes(reviewerHead), false);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
    ) as {
      status: string;
      failedStage: string;
      currentHead: string;
    };
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedStage, "workflow-files-need-human");
    assert.equal(saved.currentHead, reviewerHead);
  }));
