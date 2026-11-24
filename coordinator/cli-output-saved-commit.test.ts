// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeEndedRun as describeEndedRunInferred,
  sandcastleWorktree,
} from "./cli-output.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

// The inferred signature of `describeEndedRun` requires `runId`, which the function omits when it is absent.
const describeEndedRun = describeEndedRunInferred as (input: {
  state: unknown;
  stateDirectory: string;
  options?: unknown;
  runId?: string;
}) => ReturnType<typeof describeEndedRunInferred>;

const failedState = {
  taskId: "dry-run",
  status: "failed",
  failedPhase: "implementation",
  currentPhase: "finished",
  error: 'Agent sandbox preflight probe "git status" failed',
  history: [
    {
      phase: "implementation",
      status: "failed",
      evidence: [
        { path: "evidence/dry-run/implementation-attempt-001-x.json" },
      ],
    },
  ],
  writerIdentity: { mode: "none", login: null },
};

// A repository directory, with Sandcastle's managed worktree directory present or not.
async function summaryFixture({ worktreeOnDisk }: { worktreeOnDisk: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "factory-summary-"));
  const branch = "factory/issue-217-dry";
  const { path } = sandcastleWorktree(root, branch);
  if (worktreeOnDisk) await mkdir(path, { recursive: true });
  const summary = describeEndedRun({
    state: failedState,
    stateDirectory: "/state",
    options: { runner: "sandcastle", repositoryPath: root, branch },
  });
  return { root, path, branch, summary };
}

// A run that failed after its model committed, with or without a published branch.
async function savedCommitFixture({ published }: { published: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "factory-preserve-"));
  const repository = join(root, "repo");
  const remote = join(root, "remote.git");
  const branch = "factory/issue-39";
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        repository,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@e.invalid",
      ].concat(args),
      { encoding: "utf8" }
    ).trim();
  createScratchRepo(repository);
  createScratchRepo(remote, { bare: true });
  git("remote", "add", "origin", remote);
  git("commit", "-q", "--allow-empty", "-m", "seed");
  git("checkout", "-q", "-b", branch);
  git("commit", "-q", "--allow-empty", "-m", "implementation");
  const publishedHead = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "reviewer");
  const saved = git("rev-parse", "HEAD");
  // The task branch lives in its own worktree in a real run; the source checkout is on main.
  git("checkout", "-q", "main");
  if (published)
    git("push", "-q", "origin", `${publishedHead}:refs/heads/${branch}`);
  const state = {
    ...failedState,
    failedPhase: "review",
    history: [
      {
        phase: "implementation",
        status: "completed",
        result: { head: publishedHead },
      },
      { phase: "review", status: "failed", modelWork: { head: saved } },
    ],
    ...(published ? { publication: { branch, commit: publishedHead } } : {}),
  };
  const summary = describeEndedRun({
    state,
    stateDirectory: "/state",
    options: { runner: "sandcastle", repositoryPath: repository, branch },
  });
  return {
    root,
    git,
    remote,
    branch,
    saved,
    savedBranch: `${branch}-saved-${saved.slice(0, 7)}`,
    publishedHead,
    summary,
  };
}

test("a failed run whose phase committed prints a local-only command, listed before the cleanup, even when the branch was published", async () => {
  const f = await savedCommitFixture({ published: true });
  try {
    const { summary } = f;
    assert.ok(
      Object.keys(summary).indexOf("preserveCommand") <
        Object.keys(summary).indexOf("cleanupCommand")
    );
    assert.equal(summary.preserveCommand!.includes(f.saved), true);
    assert.equal(/push/.test(summary.preserveCommand!), false);
    const remoteBefore = execFileSync(
      "git",
      ["-C", f.remote, "rev-parse", f.branch],
      { encoding: "utf8" }
    ).trim();
    assert.equal(
      spawnSync("sh", ["-c", summary.preserveCommand!], { encoding: "utf8" })
        .status,
      0
    );
    assert.equal(f.git("rev-parse", f.savedBranch), f.saved);
    // No remote write: the pull request branch is where the run published it.
    assert.equal(remoteBefore, f.publishedHead);
    assert.equal(
      execFileSync("git", ["-C", f.remote, "rev-parse", f.branch], {
        encoding: "utf8",
      }).trim(),
      f.publishedHead
    );
    // The saved commit survives the cleanup on the local saved branch.
    assert.equal(spawnSync("sh", ["-c", summary.cleanupCommand!]).status, 0);
    assert.equal(f.git("branch", "--list", f.branch), "");
    assert.equal(f.git("rev-parse", f.savedBranch), f.saved);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("with no published branch the preserve command keeps the saved commit on a local branch", async () => {
  const f = await savedCommitFixture({ published: false });
  try {
    assert.equal(
      spawnSync("sh", ["-c", f.summary.preserveCommand!], { encoding: "utf8" })
        .status,
      0
    );
    assert.equal(spawnSync("sh", ["-c", f.summary.cleanupCommand!]).status, 0);
    assert.equal(f.git("branch", "--list", f.branch), "");
    assert.equal(f.git("rev-parse", f.savedBranch), f.saved);
    assert.equal(/push/.test(f.summary.preserveCommand!), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed run whose phases saved no commit prints no preserve command", async () => {
  const f = await summaryFixture({ worktreeOnDisk: false });
  try {
    assert.equal(f.summary.preserveCommand, null);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
