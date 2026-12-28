import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { runTask } from "./engine.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import { parseRunRepository } from "./saved-run-validation.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import type { ChangedFile } from "./publication.ts";

export const start = "1".repeat(40);
export const implemented = "3".repeat(40);
export const edited = "2".repeat(40);
export const summary = "Fixed the loader's fallback.";
// The body the pull request already has, and the text fields a reviewer returns to rewrite it.
export const prBody =
  "## Summary\nChange\n## Evidence\nChecked\n## Merge Danger\nNone";
export const prText = {
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Checked",
  prMergeDanger: "None",
};

interface ReviewReply {
  result: "reviewed" | "question" | "blocked";
  reviewedHead?: string;
  head?: string;
  prSummary?: string;
  prEvidence?: string;
  prMergeDanger?: string;
  summary?: string;
  details?: string;
  questions?: string[];
  blocker?: string;
  findings?: readonly object[];
  criteria?: readonly object[];
  audit?: object;
}

interface ReviewFixtureOptions {
  mode?: "review" | "implementation" | "local";
  taskId?: string;
  implementationSummary?: string;
  failure?: Error;
  failPreflight?: boolean;
  // `true` fails the reviewer's head and the baseline; "every-head" fails every check of the first run.
  failChecks?: boolean | "every-head";
  failPush?: boolean;
  failUpdate?: boolean;
  failReady?: boolean;
  resume?: ReviewReply | Error | "push-error";
  // What the published commits change.
  changedFiles?: ChangedFile[];
  // Whether a commit the reviewer made builds on the head it reviewed (false: it replaced that commit).
  reviewerBuildsOnHead?: boolean;
  // Whether a commit the reviewer made merged another branch into the head it reviewed.
  reviewerMergesIn?: boolean;
  // The execution config both the first run and a resume record; a resume must match the saved one.
  executionConfig?: RunTaskOptions["executionConfig"];
  // Run once publication validation would be done, just before the push: a stop that arrives during it.
  duringValidation?: () => void;
  // Run when publication reads the remote branch: a stop that arrives after the review, with or without a push to come.
  duringRemoteRead?: () => void;
  // Collects the pushed commits, for a test that also reads them when the run rejects.
  pushes?: string[];
  signal?: AbortSignal;
}

// A `reviewed` result names the head it reviewed, the one the review phase was given; the other results never do.
function namingReviewedHead(reply: ReviewReply, head?: string) {
  return reply.result === "reviewed" && !("reviewedHead" in reply)
    ? { ...reply, reviewedHead: head }
    : reply;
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
    resume,
    changedFiles = [],
    reviewerBuildsOnHead = true,
    reviewerMergesIn = false,
    executionConfig,
    duringValidation,
    duringRemoteRead,
    pushes = [],
    signal,
  }: ReviewFixtureOptions = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "factory-stopped-review-"));
  const reports: string[] = [];
  const comments: string[] = [];
  let readied = 0;
  let resuming = false;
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
        assert.ok(resume);
        return "refs/factory/retained";
      },
      async changedFiles() {
        return changedFiles;
      },
      async isAncestor() {
        return reviewerBuildsOnHead;
      },
      async hasMerge() {
        return reviewerMergesIn;
      },
      async remoteBranchSha() {
        duringRemoteRead?.();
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
        duringValidation?.();
        await onPush?.();
        pushes.push(commit);
        remote = commit;
        if (failPush || (resuming && resume === "push-error")) throw pushError;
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
      async getPullRequest() {
        return {
          body: `Text\n\n<!-- software-factory-run:${taskId} -->\nHead: ${start}\n`,
        };
      },
      async updatePullRequest() {
        if (failUpdate) throw updateError;
      },
      async postReviewComment({ body }: { body: string }) {
        if (comments.length > 0)
          return { id: 1, bodyPresent: comments[0] === body };
        comments.push(body);
        return { id: 1, bodyPresent: true };
      },
      async markReady() {
        readied += 1;
        if (failReady && !resuming) throw readyError;
        return { ...pullRequest, draft: false };
      },
    },
  };
  try {
    createScratchRepo(dir);
    const run = () =>
      runTask(
        { id: taskId, input: { head: start } },
        {
          async run(
            phase,
            { head, baseline }: { head?: string; baseline?: boolean },
          ) {
            if (phase === "implementation") {
              return {
                result: "implemented",
                head: implemented,
                ...prTextFields,
                prTitle: "feat: update loader",
                summary: implementationSummary,
              };
            }
            if (phase === "review") {
              if (resuming && resume instanceof Error) throw resume;
              if (
                resuming &&
                resume &&
                resume !== "push-error" &&
                !(resume instanceof Error)
              )
                return namingReviewedHead(resume, head);
              if (failure) throw failure;
              return namingReviewedHead(review, head);
            }
            assert.equal(phase, "checks");
            const failing = head === edited || baseline;
            if (
              !resuming &&
              (failChecks === "every-head" || failing) &&
              failChecks
            )
              return { result: "failed", findings: ["loader check failed"] };
            return { result: "passed" };
          },
        },
        dir,
        {
          ...(resume &&
            ((resuming
              ? {
                  resumeChecks: true,
                  reopenRunRepository: parseRunRepository,
                }
              : {
                  initializeRunRepository: async ({ record }) => {
                    await record({
                      version: 1,
                      repositoryPath: dir,
                      sourcePath: dir,
                      startingCommit: start,
                      currentHead: start,
                      taskRef: "refs/heads/factory/stopped-review",
                      status: "initialized",
                    });
                  },
                }) satisfies RunTaskOptions)),
          coordinatorIdentity: {
            commit: "a".repeat(40),
            dirty: false,
            dirtyDigest: null,
          },
          ...(executionConfig && { executionConfig }),
          ...(signal && { signal }),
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
        },
      );
    const expectedError =
      failure ??
      (failPreflight ? preflightError : undefined) ??
      (failPush ? pushError : undefined) ??
      (failUpdate ? updateError : undefined) ??
      (failReady ? readyError : undefined);
    let state = expectedError
      ? await assert.rejects(run(), expectedError).then(() => undefined)
      : await run();
    const firstReport = reports[0];
    if (resume) {
      resuming = true;
      const retryError =
        resume instanceof Error
          ? resume
          : resume === "push-error"
            ? pushError
            : undefined;
      state = retryError
        ? await assert.rejects(run(), retryError).then(() => undefined)
        : await run();
    }
    let status: string | undefined;
    if (state) {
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
      return { report: report.body, status, comments, pushes, state, readied };
    }
    assert.equal(reports.length, resume ? 2 : 1);
    const report = reports.at(-1);
    assert.ok(report);
    const saved: unknown = JSON.parse(
      await readFile(join(dir, `${taskId}.json`), "utf8"),
    );
    return {
      report,
      firstReport,
      status,
      comments,
      pushes,
      state,
      saved,
      readied,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
