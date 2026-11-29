import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.ts";

export const start = "1".repeat(40);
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

export async function runReview(
  review: ReviewReply,
  {
    failChecks = false,
    failPush = false,
    failUpdate = false,
    failReady = false,
  } = {}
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
  let remote = start;
  const publication = {
    git: {
      async retainCommit() {
        assert.fail("The fixture has no independent run repository");
      },
      async remoteBranchSha() {
        return remote;
      },
      async publishBranch({
        branch,
        commit,
      }: {
        branch: string;
        commit: string;
      }) {
        pushes.push(commit);
        remote = commit;
        if (failPush) throw pushError;
        return { branch, commit };
      },
    },
    tracker: {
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
    const run = runTask(
      { id: "stopped-review", input: { head: start } },
      {
        async run(
          phase,
          { head, baseline }: { head?: string; baseline?: boolean }
        ) {
          if (phase === "review") return review;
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
        reviewPullRequest: {
          ...pullRequest,
          title: "feat: update loader",
          body: prBody,
          branch: "factory/original",
          head: start,
          comparison: { targetBranch: "main" },
        },
        publication,
        report: {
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
    let status: string | undefined;
    if (failPush || failUpdate || failReady) {
      await assert.rejects(
        run,
        failPush ? pushError : failUpdate ? updateError : readyError
      );
    } else {
      const state = await run;
      assert.ok(
        state &&
          typeof state === "object" &&
          "status" in state &&
          typeof state.status === "string"
      );
      status = state.status;
    }
    assert.equal(reports.length, 1);
    const [report] = reports;
    assert.ok(report);
    return { report, status, comments, pushes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
