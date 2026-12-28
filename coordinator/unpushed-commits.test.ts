// A run that reaches its deadline with commits on the task branch that were never pushed: the run pushes them to the
// draft pull request, says on it that they are unchecked, and names them in the ended-run report. Fake git writer and
// tracker; the runner aborts the run with the deadline's own error. Never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { gitAt, implemented } from "./engine-fixtures.ts";
import { withStopCode } from "./stop-code.ts";
import type { CommentArgs } from "./final-review-fixture.ts";
import { rescueUnpushedCommits } from "./unpushed-commits.ts";

const PUBLISHED = editedHead;
const FIRST = "5".repeat(40);
const SECOND = "6".repeat(40);
const COMMITS = [
  { sha: FIRST, subject: "fix(review): stop the retry loop" },
  { sha: SECOND, subject: "fix(ci): repair the lint failure" },
];

interface Script {
  commits?: { sha: string; subject: string }[];
  push?: (request: PushRequest) => Promise<unknown>;
}

interface PushRequest {
  branch: string;
  commit: string;
  expectedRemoteSha: string;
  timeoutMs: number;
}

// A run whose review turn hits the deadline after the draft pull request was published.
async function deadlineRun({ commits = COMMITS, push }: Script = {}) {
  const comments: CommentArgs[] = [];
  const pushes: PushRequest[] = [];
  const marked: string[] = [];
  const reports: string[] = [];
  await withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const controller = new AbortController();
    const deadline = withStopCode(
      new Error("Run exceeded its deadline"),
      "timeout",
    );
    const runner = {
      async run(phase: string) {
        if (phase === "implementation") return implemented(PUBLISHED);
        if (phase === "checks") return { result: "passed" };
        controller.abort(deadline);
        throw deadline;
      },
    };
    const git = {
      ...gitAt(() => PUBLISHED),
      async publishBranch({
        branch,
        commit,
      }: {
        branch: string;
        commit: string;
      }) {
        return { branch, commit };
      },
      async unpushedCommits() {
        return commits;
      },
      async pushUnchecked(request: PushRequest) {
        pushes.push(request);
        return await (push?.(request) ?? Promise.resolve({}));
      },
    };
    const tracker = {
      async findPullRequest() {
        return null;
      },
      async createDraftPullRequest() {
        return {
          number: 7,
          url: "https://example.invalid/pull/7",
          draft: true,
        };
      },
      async postReviewComment(args: CommentArgs) {
        comments.push(args);
        return { id: 1 };
      },
      async markReady() {
        marked.push("ready");
        return {};
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, {
        coordinatorIdentity,
        signal: controller.signal,
        startFromMain: { repositoryPath: source },
        async initializeRunRepository({ record }) {
          await record({ ...metadata, taskWorkspace: "/run/workspace" });
          return metadata;
        },
        report: {
          repo: "o/r",
          issue: 7,
          reporter: {
            async publish({ body }: { body: string }) {
              reports.push(body);
              return { status: "published", commentId: 42 };
            },
          },
        },
        publication: { git, tracker },
      }),
      /exceeded its deadline/u,
    );
  });
  return { report: reports.at(-1) ?? "", comments, pushes, marked };
}

test("commits left on the task branch at the deadline are pushed to the draft pull request with a note that they are unchecked", async () => {
  const { report, comments, pushes, marked } = await deadlineRun();
  const [push, ...morePushes] = pushes;
  assert.ok(push);
  assert.deepEqual(morePushes, []);
  assert.equal(push.commit, SECOND);
  assert.equal(push.expectedRemoteSha, PUBLISHED);
  assert.ok(push.timeoutMs > 0 && push.timeoutMs <= 5 * 60_000);
  assert.deepEqual(marked, []);
  const [note, ...moreComments] = comments;
  assert.ok(note);
  assert.deepEqual(moreComments, []);
  assert.match(note.body, /not passed the coordinator's final checks/u);
  assert.match(note.body, /hook gate/u);
  assert.match(note.body, /fix\(ci\): repair the lint failure/u);
  assert.match(report, /2 commits/u);
  assert.match(report, /fix\(review\): stop the retry loop/u);
  assert.match(report, /fix\(ci\): repair the lint failure/u);
  assert.match(report, /pushed to the draft pull request/u);
  assert.match(report, /\/run\/workspace/u);
  assert.match(report, /not passed the final checks/u);
  assert.doesNotMatch(report, /Re-run the task/u);
  assert.match(report, /Review: none/u);
});

test("a push that fails is reported and the commits are still named", async () => {
  const { report, comments } = await deadlineRun({
    push: async () => {
      throw new Error("git push; category=timeout; exit=unknown");
    },
  });
  assert.deepEqual(comments, []);
  assert.match(report, /not pushed/u);
  assert.match(report, /category=timeout/u);
  assert.match(report, /fix\(review\): stop the retry loop/u);
  assert.match(report, /fix\(ci\): repair the lint failure/u);
  assert.match(report, /factory\/independent-task/u);
});

test("a deadline with no unpushed commits reports as before", async () => {
  const { report, comments, pushes } = await deadlineRun({ commits: [] });
  assert.deepEqual(pushes, []);
  assert.deepEqual(comments, []);
  assert.match(report, /Re-run the task/u);
  assert.doesNotMatch(report, /unpushed|not pushed/iu);
});

test("a pull request review run that reaches its deadline pushes nothing to the reviewed pull request", async () => {
  const pushes: unknown[] = [];
  const comments: unknown[] = [];
  const controller = new AbortController();
  controller.abort(
    withStopCode(new Error("Run exceeded its deadline"), "timeout"),
  );
  const state: Parameters<typeof rescueUnpushedCommits>[0]["state"] = {
    runRepository: { repositoryPath: "/run", taskRef: "refs/heads/task" },
    pullRequestReview: { number: 5, factoryOwned: false },
    publication: {
      branch: "someone-elses",
      commit: PUBLISHED,
      pullRequest: { number: 5, url: "https://example.invalid/pull/5" },
    },
  };
  await rescueUnpushedCommits({
    publication: {
      git: {
        unpushedCommits: async () => COMMITS,
        pushUnchecked: async (request) => void pushes.push(request),
      },
      tracker: { postReviewComment: async (r: unknown) => comments.push(r) },
    },
    task,
    state,
    signal: controller.signal,
  });
  assert.deepEqual(pushes, []);
  assert.deepEqual(comments, []);
  assert.equal(state.unpushedCommits, undefined);
});

// The rescue state of a deadline run whose review left a commit that was not pushed.
async function rescueWithReviewerCommit(
  push: () => Promise<unknown>,
): Promise<{ unpushedReviewCommit?: unknown }> {
  const controller = new AbortController();
  controller.abort(
    withStopCode(new Error("Run exceeded its deadline"), "timeout"),
  );
  const state: Parameters<typeof rescueUnpushedCommits>[0]["state"] = {
    runRepository: { repositoryPath: "/run", taskRef: "refs/heads/task" },
    unpushedReviewCommit: SECOND,
    publication: {
      branch: "factory/task",
      commit: PUBLISHED,
      pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
    },
  };
  await rescueUnpushedCommits({
    publication: {
      git: { unpushedCommits: async () => COMMITS, pushUnchecked: push },
    },
    task,
    state,
    signal: controller.signal,
  });
  return state;
}

test("the reviewer commit is no longer unpushed once the deadline push has pushed it", async () => {
  const state = await rescueWithReviewerCommit(async () => ({}));
  assert.equal(state.unpushedReviewCommit, undefined);
});

test("the reviewer commit stays unpushed when the deadline push fails", async () => {
  const state = await rescueWithReviewerCommit(async () => {
    throw new Error("git push; category=timeout; exit=unknown");
  });
  assert.equal(state.unpushedReviewCommit, SECOND);
});

test("a note that cannot be posted within its limit is recorded as failed and the run goes on", async () => {
  const controller = new AbortController();
  controller.abort(
    withStopCode(new Error("Run exceeded its deadline"), "timeout"),
  );
  const state: Parameters<typeof rescueUnpushedCommits>[0]["state"] = {
    runRepository: { repositoryPath: "/run", taskRef: "refs/heads/task" },
    publication: {
      branch: "factory/task",
      commit: PUBLISHED,
      pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
    },
  };
  await rescueUnpushedCommits({
    publication: {
      git: {
        unpushedCommits: async () => COMMITS,
        pushUnchecked: async () => ({}),
      },
      tracker: { postReviewComment: () => new Promise(() => {}) },
    },
    task,
    state,
    signal: controller.signal,
    noteLimitMs: 20,
  });
  assert.equal(state.unpushedCommits?.push.status, "pushed");
  assert.equal(state.unpushedCommits?.note?.status, "failed");
});
