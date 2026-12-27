// The report of a publishing run: the branch, the pull request and the published or re-checked commit, and how a
// final-checks failure words the pull request's draft state. Fake publication writers and tracker client; never GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import type { PhaseContext, RunTaskOptions } from "./run-task-types.ts";
import {
  FIXED,
  fakeClient,
  NEXT,
  prText,
  reportOptions,
  task,
  withState,
  type PhaseFake,
  type ReportRun,
} from "./report-fixtures.ts";

type Branch = { branch: string };
interface PullRequest {
  number: number;
  url: string;
  draft: boolean;
}
// The engine types the publication's `git` as a weak type with only `retainCommit`, which this fake does not have.
type FakePublication = NonNullable<RunTaskOptions["publication"]> & {
  git: {
    changedFiles(): Promise<never[]>;
    remoteBranchSha(args: Branch): Promise<string | null>;
    publishBranch(args: Branch & { commit: string }): Promise<unknown>;
  };
};

function publicationFor(events: unknown[][] = []): FakePublication {
  const remote = new Map<string, string>();
  return {
    git: {
      async changedFiles() {
        return [];
      },
      async remoteBranchSha({ branch }: Branch) {
        return remote.get(branch) ?? null;
      },
      async publishBranch(args: Branch & { commit: string }) {
        events.push(["push", args.commit]);
        remote.set(args.branch, args.commit);
        return { branch: args.branch, commit: args.commit };
      },
    },
    tracker: {
      async findPullRequest() {
        return null;
      },
      async createDraftPullRequest() {
        return {
          number: 12,
          url: "https://example.invalid/pull/12",
          draft: true,
        };
      },
      async postReviewComment() {
        return { id: 5 };
      },
      async updatePullRequest(args: unknown) {
        events.push(["edit-pr", args]);
      },
      async markReady({ pullRequest }: { pullRequest: PullRequest }) {
        return { ...pullRequest, draft: false };
      },
    },
  };
}

const publishingRunner = (overrides: Record<string, PhaseFake> = {}) => ({
  async run(phase: string, context: PhaseContext) {
    if (overrides[phase]) return overrides[phase](context);

    if (phase === "implementation")
      return { result: "implemented", head: NEXT, ...prText };
    if (phase === "checks") return { result: "passed" };
    return {
      result: "reviewed",
      reviewedHead: context.currentHead,
      head: context.currentHead,
    };
  },
});

test("an end-to-end publishing run reports the branch, pull request and the published commit", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(task, publishingRunner(), dir, {
      ...reportOptions(client),
      publication: publicationFor(),
    });
    assert.equal(state.status, "human-review");
    const body = client.comments[0]!.body;
    assert.match(body, /- Branch: factory\/report-task/);
    assert.match(body, /- Pull request: https:\/\/example\.invalid\/pull\/12/);
    // Final checks were skipped because the reviewer left the head alone: the claim still names the published commit.
    assert.match(body, new RegExp(`- Checks passed for commit ${NEXT}`));
    // finalReview() records the unchanged head as the review result: that is not a reviewer commit.
    assert.match(body, new RegExp(`- Implementation commit: ${NEXT}`));
    assert.doesNotMatch(body, /Reviewer commit/);
  }));

test("after a reviewer commit the report names the re-checked commit", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(
      task,
      publishingRunner({
        review: () => ({
          result: "reviewed",
          reviewedHead: NEXT,
          head: FIXED,
          ...prText,
        }),
      }),
      dir,
      { ...reportOptions(client), publication: publicationFor() },
    );
    const body = client.comments[0]!.body;
    assert.match(body, new RegExp(`- Checks passed for commit ${FIXED}`));
    assert.match(body, new RegExp(`- Reviewer commit: ${FIXED}`));
  }));

test("final checks that keep failing say so and that the pull request stayed draft", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let checks = 0;
    const state: ReportRun = await runTask(
      task,
      publishingRunner({
        review: () => ({
          result: "reviewed",
          reviewedHead: NEXT,
          head: FIXED,
          ...prText,
        }),
        checks: (c) =>
          c.baseline || ++checks === 1
            ? { result: "passed" }
            : { result: "failed", findings: ["boom"] },
        correction: (c) => ({
          result: "implemented",
          head: c.head === FIXED ? "5".repeat(40) : "6".repeat(40),
        }),
      }),
      dir,
      { ...reportOptions(client), publication: publicationFor() },
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0]!.body;
    assert.match(body, /final checks/i);
    assert.match(body, /pull request stayed draft/i);
    assert.match(body, /- Pull request: https:\/\/example\.invalid\/pull\/12/);
  }));

// A final-checks failure whose pull request has the recorded draft flag, as a --review-pr run keeps it.
const finalChecksFailed = (draft: boolean | undefined) => ({
  taskId: "final-task",
  status: "checks-failed",
  failedStage: "final-checks",
  startingCommit: "1".repeat(40),
  currentHead: "3".repeat(40),
  publication: {
    branch: "factory/report-task",
    pullRequest: { number: 12, url: "https://example.invalid/pull/12", draft },
  },
  history: [],
});

test("a final-checks failure on an already-ready pull request does not say it stayed draft", () => {
  const body = buildRunReport(finalChecksFailed(false));
  assert.match(body, /final checks.*did not pass/i);
  assert.match(body, /The review was not completed\./);
  assert.doesNotMatch(body, /draft/i);
});

test("a final-checks failure without a recorded pull request state does not claim draft", () => {
  const state = finalChecksFailed(undefined);
  delete state.publication.pullRequest.draft;
  assert.doesNotMatch(buildRunReport(state), /draft/i);
});

test("a final-checks failure on a draft pull request says it stayed draft", () => {
  assert.match(
    buildRunReport(finalChecksFailed(true)),
    /The pull request stayed draft\./,
  );
});
