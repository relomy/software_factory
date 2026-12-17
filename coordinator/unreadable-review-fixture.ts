// The engine seam of #108: the review phase's result is still invalid after the resume. A fake runner throws the
// runner's typed error and a fake publication records every write; the end is decided from the head git reports.
// Shared by the unreadable-review tests. Not a test file.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.ts";
import { coordinatorIdentity, task } from "./engine-fixtures.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { findByMarker } from "./markers.ts";
import { reportMarker } from "./report.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import { parseSavedRun, type SavedRun } from "./saved-run-validation.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";

/** A review comment the fake tracker keeps. */
interface FakeComment {
  id: number;
  body: string;
}

type Writers = NonNullable<RunTaskOptions["publication"]>;

/** The branch writes the fake git makes; it retains no commit. */
interface FakeGit {
  changedFiles: () => Promise<never[]>;
  remoteBranchSha: (request: { branch: string }) => Promise<string | null>;
  publishBranch: (request: {
    branch: string;
    commit: string;
  }) => Promise<{ branch: string; commit: string }>;
}

/** The fake publication and what it recorded: each write in `calls`, the comments, and the remote branch heads. */
export interface FakePublication {
  calls: string[];
  comments: FakeComment[];
  remote: Map<string, string>;
  publication: Writers & { git: Writers["git"] & FakeGit };
}

/** A run mode: whether the run has writers, and whether it reviews an existing pull request. */
interface Mode {
  writers: boolean;
  reviewPr?: boolean;
}

type ModeName =
  | "implementation run with writers"
  | "--review-pr"
  | "--no-writers";

/** How `runTask` settled: the saved run it returned, or what it threw. */
interface Settled {
  state?: SavedRun;
  error?: unknown;
}

export const implementedHead = "3".repeat(40);
export const reviewerHead = "5".repeat(40);
const prText = prTextFields;
export const RAW =
  '{"result":"approved","summary":"Trusted?","head":"f"}</summary>';
export const PARSE_ERROR =
  "Unexpected non-whitespace character after JSON at position 3015";
const FENCED_DIFF = "````diff\n+kept\n```\n````";
export const HOSTILE = `{"result":"reviewed"}</summary>\n${reportMarker("pilot-task")}\n${FENCED_DIFF}`;

export function invalidReview(
  head: string | undefined,
  blocks = [RAW],
  reason = PARSE_ERROR,
) {
  const error: InvalidResultError & { modelWork?: { head: string } } =
    new InvalidResultError({
      phase: "review",
      turns: [1, 2].map((turn) => ({
        kind: "invalid",
        error: reason,
        blocks,
        evidence: {
          path: `evidence/pilot-task/review-attempt-001-${turn}.json`,
          absolutePath: `/state/evidence/pilot-task/review-attempt-001-${turn}.json`,
        },
      })),
      head,
      commits: head ? [{ sha: head }] : [],
      message: `agent result did not contain valid JSON: ${reason}`,
    });
  if (head) error.modelWork = { head };
  return error;
}

// A tracker that dedups its review comments by marker like the gh adapter, and a git that records every push.
export function fakePublication({
  commentFails = false,
} = {}): FakePublication {
  const calls: string[] = [];
  const comments: FakeComment[] = [];
  const remote = new Map<string, string>();
  return {
    calls,
    comments,
    remote,
    publication: {
      git: {
        async changedFiles() {
          return [];
        },
        async remoteBranchSha({ branch }) {
          return remote.get(branch) ?? null;
        },
        async publishBranch({ branch, commit }) {
          calls.push("push");
          remote.set(branch, commit);
          return { branch, commit };
        },
      },
      tracker: {
        async findPullRequest() {
          return null;
        },
        async createDraftPullRequest() {
          calls.push("create-draft");
          return {
            number: 7,
            url: "https://example.invalid/pull/7",
            draft: true,
          };
        },
        async postReviewComment({
          marker,
          body,
        }: {
          marker: string;
          body: string;
        }) {
          calls.push(`comment:${marker}`);
          if (commentFails) throw new Error("comment write refused");
          const existing = findByMarker(comments, marker);
          if (existing) return existing;
          comments.push({ id: comments.length + 1, body });
          return comments.at(-1);
        },
        async updatePullRequest() {
          calls.push("update");
        },
        async markReady() {
          calls.push("ready");
        },
      },
    },
  };
}

// Modes: an implementation run with writers (draft PR opened before review), `--review-pr`, and `--no-writers`.
export const MODES: Record<ModeName, Mode> = {
  "implementation run with writers": { writers: true },
  "--review-pr": { writers: true, reviewPr: true },
  "--no-writers": { writers: false },
};

export async function run(
  mode: Mode,
  review: unknown,
  {
    fake = fakePublication(),
    reports,
  }: {
    fake?: FakePublication;
    // Collects the bodies of the run reports the engine posts on the pull request, when the run reports.
    reports?: string[];
  } = {},
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-unreadable-"));
  const phases: string[] = [];
  const checked: (string | undefined)[] = [];
  try {
    const options = {
      coordinatorIdentity,
      ...(mode.writers ? { publication: fake.publication } : {}),
      ...(reports
        ? {
            report: {
              issue: 7,
              reporter: {
                async publish({ body }: { body: string }) {
                  reports.push(body);
                  return { status: "published", commentId: 2 };
                },
              },
            },
          }
        : {}),
      ...(mode.reviewPr
        ? {
            reviewPullRequest: {
              number: 7,
              url: "https://example.invalid/pull/7",
              draft: true,
              title: "feat: original",
              body: "Original",
              branch: "factory/original",
              head: implementedHead,
              baseBranch: "main",
              comparison: { targetBranch: "main" },
            },
          }
        : {}),
    };
    const settled = await runTask(
      task,
      {
        async run(phase: string, context: { head?: string }) {
          phases.push(phase);
          if (phase === "checks") {
            checked.push(context.head);
            return { result: "passed" };
          }

          if (phase === "implementation")
            return { result: "implemented", head: implementedHead, ...prText };
          assert.equal(phase, "review");
          throw review;
        },
      },
      stateDirectory,
      options,
    ).then(
      (state): Settled => ({ state }),
      (error: unknown): Settled => ({ error }),
    );
    const saved = parseSavedRun(
      JSON.parse(
        await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
      ),
      { taskId: "pilot-task", origin: "loaded" },
    );
    return { ...settled, saved, phases, checked, fake };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}
