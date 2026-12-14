// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeEndedRun as describeEndedRunInferred,
  sandcastleWorktree,
} from "./cli-output.ts";
import { savedCommitCommands } from "./ended-run-text.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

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

// A failed run's source checkout and its independent run repository: the clone the run worked in, which holds the
// task branch, its Sandcastle worktree and the commits the model left, and which the source checkout does not.
async function savedCommitFixture({
  published,
  taskWorkspace,
}: {
  published: boolean;
  taskWorkspace?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "factory-preserve-"));
  const source = join(root, "source");
  const run = join(root, "run");
  const remote = join(root, "remote.git");
  const branch = "factory/issue-39";
  createScratchRepo(source);
  createScratchRepo(remote, { bare: true });
  git(source, "remote", "add", "origin", remote);
  git(source, "commit", "-q", "--allow-empty", "-m", "seed");
  const seed = git(source, "rev-parse", "HEAD");
  git(source, "push", "-q", "origin", "main");
  // The operator's own branch of the task's name is not the run's, and the run's cleanup must not touch it.
  git(source, "branch", branch);
  // As `initializeRunRepository` makes it: an independent clone with no remote, the task branch at the start.
  createScratchRepo(run);
  git(run, "fetch", "-q", source, seed);
  git(run, "checkout", "-q", "--detach", seed);
  git(run, "update-ref", `refs/heads/${branch}`, seed);
  const { path } = sandcastleWorktree(run, branch);
  git(run, "worktree", "add", "-q", path, branch);
  git(path, "commit", "-q", "--allow-empty", "-m", "implementation");
  const publishedHead = git(path, "rev-parse", "HEAD");
  git(path, "commit", "-q", "--allow-empty", "-m", "reviewer");
  const saved = git(path, "rev-parse", "HEAD");
  if (published)
    git(run, "push", "-q", remote, `${publishedHead}:refs/heads/${branch}`);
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
    runRepository: {
      repositoryPath: run,
      ...(taskWorkspace ? { taskWorkspace: path } : {}),
    },
    ...(published ? { publication: { branch, commit: publishedHead } } : {}),
  };
  const summary = describeEndedRun({
    state,
    stateDirectory: "/state",
    options: { runner: "sandcastle", repositoryPath: source, branch },
  });
  return {
    root,
    source,
    run,
    remote,
    branch,
    seed,
    saved,
    savedBranch: `${branch}-saved-${saved.slice(0, 7)}`,
    publishedHead,
    worktree: path,
    summary,
  };
}

const sh = (command: string) => spawnSync("sh", ["-c", command]);

for (const published of [true, false]) {
  test(`the printed commands save a run-only commit in the source checkout and clean up the run repository (${published ? "branch published" : "nothing published"})`, async () => {
    const f = await savedCommitFixture({ published });
    try {
      const { summary } = f;
      assert.ok(
        Object.keys(summary).indexOf("preserveCommand") <
          Object.keys(summary).indexOf("cleanupCommand"),
      );
      assert.ok(summary.preserveCommand!.includes(f.run));
      assert.ok(summary.cleanupCommand!.includes(f.run));
      assert.equal(summary.cleanupCommand!.includes(f.source), false);
      assert.equal(summary.worktreePath, f.worktree);
      assert.equal(/push/.test(summary.preserveCommand!), false);
      // The source checkout lacks the commit, so only a fetch from the run repository can save it.
      assert.equal(
        spawnSync("git", ["-C", f.source, "cat-file", "-e", f.saved]).status,
        1,
      );
      const remoteBefore = spawnSync("git", [
        "-C",
        f.remote,
        "rev-parse",
        "--verify",
        "-q",
        f.branch,
      ]).stdout.toString();
      assert.equal(sh(summary.preserveCommand!).status, 0);
      assert.equal(git(f.source, "rev-parse", f.savedBranch), f.saved);
      // No remote write: the pull request branch is where the run published it.
      assert.equal(
        spawnSync("git", [
          "-C",
          f.remote,
          "rev-parse",
          "--verify",
          "-q",
          f.branch,
        ]).stdout.toString(),
        remoteBefore,
      );
      assert.equal(sh(summary.cleanupCommand!).status, 0);
      // The run's worktree and branch are gone; the saved branch and the operator's own branch stay.
      assert.equal(existsSync(f.worktree), false);
      assert.equal(git(f.run, "branch", "--list", f.branch), "");
      assert.equal(
        git(f.run, "worktree", "list", "--porcelain").includes(f.worktree),
        false,
      );
      assert.equal(git(f.source, "rev-parse", f.savedBranch), f.saved);
      assert.equal(git(f.source, "rev-parse", f.branch), f.seed);
      // A second run of the cleanup succeeds.
      assert.equal(sh(summary.cleanupCommand!).status, 0);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("the printed push, run from the source checkout after the preserve, publishes the saved commit", async () => {
  const f = await savedCommitFixture({ published: true });
  try {
    const commands = savedCommitCommands(
      {
        history: [{ status: "failed", modelWork: { head: f.saved } }],
        runRepository: { repositoryPath: f.run },
        publication: { commit: f.publishedHead },
      },
      { sourcePath: f.source, branch: f.branch },
    )!;
    assert.equal(sh(commands.preserve).status, 0);
    assert.equal(sh(commands.push).status, 0);
    assert.equal(git(f.remote, "rev-parse", f.branch), f.saved);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

for (const [name, divergent] of [
  ["a different commit", true],
  ["an ancestor of the saved commit", false],
] as const) {
  test(`the preserve command fails and leaves the saved branch alone when it already holds ${name}`, async () => {
    const f = await savedCommitFixture({ published: false });
    try {
      if (divergent)
        git(f.source, "commit", "-q", "--allow-empty", "-m", "unrelated");
      const existing = git(f.source, "rev-parse", "HEAD");
      git(f.source, "branch", f.savedBranch, divergent ? existing : f.seed);
      const before = git(f.source, "rev-parse", f.savedBranch);
      assert.notEqual(sh(f.summary.preserveCommand!).status, 0);
      assert.equal(git(f.source, "rev-parse", f.savedBranch), before);
      assert.notEqual(before, f.saved);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("a recorded task workspace is the worktree the cleanup removes", async () => {
  const f = await savedCommitFixture({ published: false, taskWorkspace: true });
  try {
    assert.equal(f.summary.worktreePath, f.worktree);
    assert.ok(f.summary.cleanupCommand!.includes(f.worktree));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a record with no run repository prints no preserve, cleanup or worktree, and never falls back to the source checkout", async () => {
  const f = await savedCommitFixture({ published: false });
  try {
    const { runRepository: _legacy, ...legacy } = {
      ...failedState,
      history: [
        { phase: "review", status: "failed", modelWork: { head: f.saved } },
      ],
      runRepository: undefined,
    };
    const summary = describeEndedRun({
      state: legacy,
      stateDirectory: "/state",
      options: {
        runner: "sandcastle",
        repositoryPath: f.source,
        branch: f.branch,
      },
    });
    assert.equal(summary.preserveCommand, null);
    assert.equal(summary.cleanupCommand, null);
    assert.equal(summary.worktreePath, null);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed run whose phases saved no commit prints no preserve command", async () => {
  const f = await savedCommitFixture({ published: false });
  try {
    const summary = describeEndedRun({
      state: { ...failedState, runRepository: { repositoryPath: f.run } },
      stateDirectory: "/state",
      options: {
        runner: "sandcastle",
        repositoryPath: f.source,
        branch: f.branch,
      },
    });
    assert.equal(summary.preserveCommand, null);
    assert.ok(summary.cleanupCommand!.includes(f.run));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
