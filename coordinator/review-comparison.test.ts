// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveReviewComparison } from "./review-comparison.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function commit(
  work: string,
  file: string,
  content: string,
  message: string
) {
  await writeFile(join(work, file), content);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

// A checkout with origin; each target branch is pushed so the resolver has to fetch it.
async function repository(body: (repo: { work: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-review-comparison-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    createScratchRepo(remote, { bare: true });
    createScratchRepo(work);
    git(work, "remote", "add", "origin", remote);
    await body({ work });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const push = (work: string, branch: string) =>
  git(work, "push", "-q", "origin", `${branch}:refs/heads/${branch}`);

test("the comparison base is the merge-base with the fetched target tip, so later base commits stay out of the review", () =>
  repository(async ({ work }) => {
    const branchPoint = await commit(work, "f.txt", "one\n", "one");
    git(work, "checkout", "-q", "-b", "factory/x");
    await commit(work, "pr.txt", "pr\n", "pr change");
    const head = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
    const targetTip = await commit(work, "later.txt", "later\n", "base moved");
    push(work, "main");

    const comparison = resolveReviewComparison({
      repositoryPath: work,
      head,
      baseBranch: "main",
    });

    assert.deepEqual(comparison, {
      targetBranch: "main",
      targetTip,
      mergeBase: branchPoint,
      head,
      diffEmpty: false,
    });
  }));

test("a custom target branch is used for the merge-base, not main", () =>
  repository(async ({ work }) => {
    const mainTip = await commit(work, "f.txt", "one\n", "one");
    git(work, "checkout", "-q", "-b", "release/1");
    const releaseTip = await commit(work, "r.txt", "r\n", "release only");
    git(work, "checkout", "-q", "-b", "factory/x");
    await commit(work, "pr.txt", "pr\n", "pr change");
    const head = git(work, "rev-parse", "HEAD");
    push(work, "main");
    push(work, "release/1");

    const comparison = resolveReviewComparison({
      repositoryPath: work,
      head,
      baseBranch: "release/1",
    });

    assert.equal(comparison.targetBranch, "release/1");
    assert.equal(comparison.targetTip, releaseTip);
    assert.equal(comparison.mergeBase, releaseTip);
    assert.notEqual(comparison.mergeBase, mainTip);
  }));

test("an empty PR diff is flagged, with and without commits in the range", () =>
  repository(async ({ work }) => {
    const tip = await commit(work, "f.txt", "one\n", "one");
    push(work, "main");
    const noCommits = resolveReviewComparison({
      repositoryPath: work,
      head: tip,
      baseBranch: "main",
    });
    assert.equal(noCommits.diffEmpty, true);
    assert.equal(noCommits.mergeBase, tip);

    git(work, "checkout", "-q", "-b", "factory/x");
    await commit(work, "f.txt", "two\n", "change");
    const head = await commit(work, "f.txt", "one\n", "revert change");
    const reverted = resolveReviewComparison({
      repositoryPath: work,
      head,
      baseBranch: "main",
    });
    assert.equal(reverted.mergeBase, tip);
    assert.equal(reverted.diffEmpty, true);
  }));

test("a target branch that cannot be fetched fails with a clear error", () =>
  repository(async ({ work }) => {
    const head = await commit(work, "f.txt", "one\n", "one");
    push(work, "main");
    assert.throws(
      () =>
        resolveReviewComparison({
          repositoryPath: work,
          head,
          baseBranch: "gone",
        }),
      /gone/
    );
    assert.throws(
      () => resolveReviewComparison({ repositoryPath: work, head }),
      /no base branch/
    );
  }));

test("a head with no common history with the target fails instead of reviewing nothing", () =>
  repository(async ({ work }) => {
    await commit(work, "f.txt", "one\n", "one");
    push(work, "main");
    git(work, "checkout", "-q", "--orphan", "factory/unrelated");
    const head = await commit(work, "u.txt", "u\n", "unrelated root");
    assert.throws(
      () =>
        resolveReviewComparison({
          repositoryPath: work,
          head,
          baseBranch: "main",
        }),
      /no common ancestor/
    );
  }));
