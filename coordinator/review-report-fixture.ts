import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { runTask } from "./engine.ts";

export const start = "1".repeat(40);
export const implemented = "3".repeat(40);
export const edited = "2".repeat(40);
export const summary = "Fixed the loader's fallback.";
export const prBody =
  "## Summary\nChange\n## Evidence\nChecked\n## Merge Danger\nNone";

interface ReviewReply {
  result: "reviewed" | "question";
  reviewedHead?: string;
  head?: string;
  prBody?: string;
  summary?: string;
  details?: string;
  questions?: string[];
}

interface ReviewFixtureOptions {
  mode?: "review" | "implementation" | "local";
  taskId?: string;
  implementationSummary?: string;
  failure?: Error;
  failPreflight?: boolean;
  failChecks?: boolean;
  failPush?: boolean;
  failUpdate?: boolean;
  failReady?: boolean;
}

export async function runReview(
  review: ReviewReply,
  {
    mode = "review",
    taskId = "stopped-review",
    implementationSummary,
    failure,
    failPreflight = false,
    failChecks = false,
    failPush = false,
    failUpdate = false,
    failReady = false,
  }: ReviewFixtureOptions = {}
) {
  const dir = await mkdtemp(join(tmpdir(), "factory-stopped-review-"));
  const reports: string[] = [];
  const comments: string[] = [];
  const pushes: string[] = [];
  const pullRequest = {
    number: 7,
    url: "https://example.invalid/pull/7",
    draft: true,
  };
  const pushError = new Error("Push outcome could not be confirmed");
  const updateError = new Error("Pull request body update failed");
  const readyError = new Error("Pull request ready transition failed");
  const preflightError = new Error("Could not read the remote branch");
  let remote: string | null = mode === "review" ? start : null;
  const local = mode === "local";
  const publication = {
    git: {
      async retainCommit() {
        assert.fail("The fixture has no independent run repository");
      },
      async remoteBranchSha() {
        if (failPreflight) throw preflightError;
        return remote;
      },
      async publishBranch({
        branch,
        commit,
        onPush,
      }: {
        branch: string;
        commit: string;
        onPush?: () => Promise<void>;
      }) {
        await onPush?.();
        pushes.push(commit);
        remote = commit;
        if (failPush) throw pushError;
        return { branch, commit };
      },
    },
    tracker: {
      async findPullRequest() {
        return null;
      },
      async createDraftPullRequest() {
        return pullRequest;
      },
      async updatePullRequest() {
        if (failUpdate) throw updateError;
      },
      async postReviewComment({ body }: { body: string }) {
        comments.push(body);
        return { id: 1 };
      },
      async markReady() {
        if (failReady) throw readyError;
        return { ...pullRequest, draft: false };
      },
    },
  };
  try {
    createScratchRepo(dir);
    const run = runTask(
      { id: taskId, input: { head: start } },
      {
        async run(
          phase,
          { head, baseline }: { head?: string; baseline?: boolean }
        ) {
          if (phase === "implementation") {
            return {
              result: "implemented",
              head: implemented,
              prTitle: "feat: update loader",
              prBody,
              summary: implementationSummary,
            };
          }
          if (phase === "review") {
            if (failure) throw failure;
            return review;
          }
          assert.equal(phase, "checks");
          if (failChecks && (head === edited || baseline))
            return { result: "failed", findings: ["loader check failed"] };
          return { result: "passed" };
        },
      },
      dir,
      {
        coordinatorIdentity: {
          commit: "a".repeat(40),
          dirty: false,
          dirtyDigest: null,
        },
        ...(mode === "review" && {
          reviewPullRequest: {
            ...pullRequest,
            title: "feat: update loader",
            body: prBody,
            branch: "factory/original",
            head: start,
            comparison: { targetBranch: "main" },
          },
        }),
        ...(!local && { publication }),
        report: local
          ? { local: true }
          : {
              issue: pullRequest.number,
              reporter: {
                async publish({ body }: { body: string }) {
                  reports.push(body);
                  return { status: "published", commentId: 2 };
                },
              },
            },
      }
    );
    const expectedError =
      failure ??
      (failPreflight ? preflightError : undefined) ??
      (failPush ? pushError : undefined) ??
      (failUpdate ? updateError : undefined) ??
      (failReady ? readyError : undefined);
    const state = expectedError
      ? await assert.rejects(run, expectedError).then(() => undefined)
      : await run;
    let status: string | undefined;
    if (!expectedError) {
      assert.ok(state && typeof state === "object" && "status" in state);
      assert.ok(typeof state.status === "string");
      status = state.status;
    }
    if (local) {
      assert.ok(state && typeof state === "object" && "report" in state);
      const { report } = state;
      assert.ok(report && typeof report === "object" && "body" in report);
      assert.equal("status" in report && report.status, "not-published");
      assert.ok(typeof report.body === "string");
      assert.equal(reports.length, 0);
      assert.equal(comments.length, 0);
      return { report: report.body, status, comments, pushes, state };
    }
    assert.equal(reports.length, 1);
    const [report] = reports;
    assert.ok(report);
    return { report, status, comments, pushes, state };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
