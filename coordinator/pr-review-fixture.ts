// Shared fixture of the PR-head review tests: a checkout on the pull request's branch with a moved-on target, the
// pull request the run reviews, a fake tracker, and a review run through the real prompt. Not a test file.
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { resolveReviewComparison } from "./review-comparison.ts";
import { runMarker } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";

/** The pull request review and publication of a saved PR-head run, which the saved-run type leaves unchecked. */
export interface ReviewedRun {
  pullRequestReview: Record<string, unknown>;
  publication: Record<string, unknown> & {
    pullRequest: Record<string, unknown>;
  };
}

// A PR-head run records its pull request review and its pull request; one that does not fails here.
export function assertReviewedRun(
  state: SavedRun,
): asserts state is SavedRun & ReviewedRun {
  assert.ok(state.pullRequestReview, "the run records its review");
  const recorded = state.publication?.pullRequest;
  assert.ok(
    typeof recorded === "object" && recorded !== null,
    "the run records its pull request",
  );
}

// A review through the prompt saw the review phase and recorded the run; one that did not fails here.
export function assertReviewed(
  result: PromptReview & { state: SavedRun },
): asserts result is Required<PromptReview> & {
  state: SavedRun & ReviewedRun;
} {
  assert.ok(
    result.context &&
      result.built &&
      result.baseCommit !== undefined &&
      result.diff !== undefined &&
      result.log !== undefined,
    "the review phase ran",
  );
  assertReviewedRun(result.state);
}

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const task = {
  id: "review-pr-7",
  title: "Review it",
  request: "r",
  input: {},
};

export async function commit(
  work: string,
  file: string,
  content: string,
  message: string,
) {
  await writeFile(join(work, file), content);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

type ReviewComparison = ReturnType<typeof resolveReviewComparison>;

/** What each test body receives: the remote and the checkout, the commits that matter, and the state directory. */
export interface PrReviewEnvironment {
  remote: string;
  work: string;
  main: string;
  branchPoint: string;
  prHead: string;
  target: string;
  comparisonFor: (head?: string) => ReviewComparison;
  stateDirectory: string;
}

// A checkout whose work tree sits on the PR branch, like the task worktree. The PR branches from `target`, which
// then moves on (unless `empty`), so the PR's changes are not the same as "everything since the target tip".
export async function environment(
  body: (env: PrReviewEnvironment) => Promise<void>,
  { target = "main", empty = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "factory-pr-review-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    createScratchRepo(remote, { bare: true });
    createScratchRepo(work);
    git(work, "remote", "add", "origin", remote);
    const main = await commit(work, "f.txt", "one\n", "one");
    git(work, "push", "-q", "origin", "main:refs/heads/main");
    if (target !== "main") {
      git(work, "checkout", "-q", "-b", target);
      await commit(work, "target.txt", "target\n", "target only");
      git(work, "push", "-q", "origin", `${target}:refs/heads/${target}`);
    }
    const branchPoint = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "factory/original");
    if (!empty) {
      await commit(work, "f.txt", "two\n", "two");
      await commit(work, "g.txt", "pr\n", "pr second commit");
    }
    const prHead = git(work, "rev-parse", "HEAD");
    git(
      work,
      "push",
      "-q",
      "origin",
      "factory/original:refs/heads/factory/original",
    );
    if (!empty) {
      git(work, "checkout", "-q", target);
      await commit(work, "later.txt", "later\n", "base moved");
      git(work, "push", "-q", "origin", `${target}:refs/heads/${target}`);
      git(work, "checkout", "-q", "factory/original");
    }
    await body({
      remote,
      work,
      main,
      branchPoint,
      prHead,
      target,
      comparisonFor: (head = prHead) =>
        resolveReviewComparison({
          repositoryPath: work,
          head,
          baseBranch: target,
        }),
      stateDirectory: join(root, "state"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export const pullRequest = (head: string, comparison: ReviewComparison) => ({
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
  title: "feat: original title",
  body: `Original body\n\n${runMarker("original-run")}\nCloses #39\nStarting commit: ${head}\nHead: ${head}\n`,
  branch: "factory/original",
  head,
  baseBranch: comparison.targetBranch,
  comparison,
});
export const prText = prTextFields;

/** The context fields a PR-head review runner reads; the engine passes them to the checks and review phases. */
export interface ReviewContext {
  head: string;
  currentHead: string;
  startingCommit: string;
  pullRequest: { body: string };
}

/** A posted review comment, as the fake tracker records it. */
export interface ReviewComment {
  body: string;
}

export function fakeTracker(events: unknown[], comments: string[] = []) {
  return {
    async findPullRequest() {
      throw new Error("must not search for a pull request");
    },
    async createDraftPullRequest() {
      throw new Error("must not create a pull request");
    },
    async postReviewComment(args: ReviewComment) {
      events.push("comment");
      comments.push(args.body);
      return { id: 1, args };
    },
    // The live body: the one `pullRequest` gives, for a pull request nobody edited.
    async getPullRequest() {
      return {
        body: `Original body\n\n${runMarker("original-run")}\nCloses #39\nStarting commit: original\nHead: original\n`,
      };
    },
    async updatePullRequest(args: unknown) {
      events.push(["edit", args]);
    },
    async markReady(args: { pullRequest: object }) {
      events.push("ready");
      return { ...args.pullRequest, draft: false };
    },
    async markDraft(args: { pullRequest: object }) {
      events.push("draft");
      return { ...args.pullRequest, draft: true };
    },
  };
}

/** The prompt `buildPhasePrompt` builds, as far as these tests read it. */
interface BuiltPrompt {
  template: string;
  arguments: { baseCommit?: string; currentCommit?: string };
}

// The real prompt the reviewer is given, built from the context the engine hands the runner, and the commands
// that prompt tells the reviewer to run, executed in the task worktree.
export function runPromptCommands(built: BuiltPrompt, work: string) {
  const { baseCommit } = built.arguments;
  assert.ok(
    built.template.includes("git diff {{baseCommit}}...HEAD"),
    "the review prompt no longer tells the reviewer how to read the range",
  );
  return {
    baseCommit,
    diff: git(work, "diff", `${baseCommit}...HEAD`),
    // The pull request review's one-page prompt (ADR 0019) names the diff only; the log is the test's own read.
    log: git(work, "log", `${baseCommit}..HEAD`, "--oneline"),
  };
}

/** What `reviewThroughPrompt` saw of the review phase; empty when the review phase did not run. */
interface PromptReview {
  context?: PhaseContext;
  built?: BuiltPrompt;
  baseCommit?: string;
  diff?: string;
  log?: string;
}

export async function reviewThroughPrompt(
  { work, prHead, comparisonFor, stateDirectory }: PrReviewEnvironment,
  { comments = [] }: { comments?: string[] } = {},
) {
  const seen: PromptReview = {};
  const runner = {
    async run(phase: string, context: PhaseContext) {
      if (phase === "checks") return { result: "passed" };
      seen.context = context;
      seen.built = await buildPhasePrompt("review", task, context, []);
      Object.assign(seen, runPromptCommands(seen.built, work));
      return {
        result: "reviewed",
        reviewedHead: context.currentHead,
        summary: "Looked at it",
      };
    },
  };
  const state = await runTask(task, runner, stateDirectory, {
    coordinatorIdentity,
    reviewPullRequest: pullRequest(prHead, comparisonFor()),
    publication: {
      git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker([], comments),
    },
  });
  return { ...seen, state };
}
