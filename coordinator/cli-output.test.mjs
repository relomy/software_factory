// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeEndedRun,
  exitCodeForStatus,
  sandcastleWorktree,
} from "./cli-output.mjs";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { describeSandcastleIgnore } from "./sandcastle-ignore.mjs";

for (const [status, code] of [
  ["human-review", 0],
  ["readiness-complete", 0],
  ["triage", 0],
  ["failed", 1],
  ["checks-failed", 2],
  ["needs-human", 3],
]) {
  test(`end status ${status} exits ${code}`, () => {
    assert.equal(exitCodeForStatus(status), code);
  });
}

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

test("an ended run's summary names each continuation with its reason and both turns' evidence files", () => {
  const summary = describeEndedRun({
    state: {
      ...failedState,
      history: [
        {
          phase: "review",
          attempt: 2,
          status: "failed",
          continuation: {
            kind: "invalid",
            reason:
              "Unexpected non-whitespace character after JSON at position 2674 (line 2 column 2674)",
            evidence: [
              "evidence/dry-run/review-attempt-002-a.json",
              "evidence/dry-run/review-attempt-002-b.json",
            ],
          },
        },
        { phase: "implementation", status: "completed" },
      ],
    },
    stateDirectory: "/state",
  });
  assert.deepEqual(summary.continuations, [
    {
      phase: "review",
      attempt: 2,
      kind: "invalid",
      reason:
        "Unexpected non-whitespace character after JSON at position 2674 (line 2 column 2674)",
      evidence: [
        "/state/evidence/dry-run/review-attempt-002-a.json",
        "/state/evidence/dry-run/review-attempt-002-b.json",
      ],
    },
  ]);
  assert.deepEqual(
    describeEndedRun({ state: failedState, stateDirectory: "/state" })
      .continuations,
    []
  );
});

// A repository directory, with Sandcastle's managed worktree directory present or not.
async function summaryFixture({ worktreeOnDisk }) {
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

test("a failed sandcastle run names the phase, error, evidence, retained worktree and exact cleanup command", async () => {
  const f = await summaryFixture({ worktreeOnDisk: true });
  try {
    const { summary } = f;
    assert.equal(summary.phase, "implementation");
    assert.match(summary.error, /preflight probe/);
    assert.deepEqual(summary.evidence, [
      "/state/evidence/dry-run/implementation-attempt-001-x.json",
    ]);
    assert.equal(summary.worktreePath, f.path);
    assert.match(summary.cleanupCommand, /worktree remove --force/);
    assert.match(summary.cleanupCommand, /branch -D/);
    assert.deepEqual(summary.writerIdentity, { mode: "none", login: null });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("the ended-run summary carries the sandbox hooks outcome, or an explicit not-run when the sandbox never opened", () => {
  const sandboxHooks = {
    outcome: "unavailable",
    directory: ".husky/_",
    reason: "it does not exist in the source checkout",
  };
  const summary = describeEndedRun({
    state: { ...failedState, sandboxHooks },
    stateDirectory: "/state",
  });
  assert.deepEqual(summary.sandboxHooks, {
    ...sandboxHooks,
    summary: describeSandboxHooks(sandboxHooks),
  });
  assert.match(summary.sandboxHooks.summary, /UNAVAILABLE/);
  const never = describeEndedRun({
    state: failedState,
    stateDirectory: "/state",
  }).sandboxHooks;
  assert.deepEqual(never, {
    outcome: "not-run",
    summary: describeSandboxHooks({ outcome: "not-run" }),
  });
});

test("the ended-run summary carries the Sandcastle ignore outcome, or an explicit not-run", () => {
  const sandcastleIgnore = { outcome: "present-incomplete" };
  const summary = describeEndedRun({
    state: { ...failedState, sandcastleIgnore },
    stateDirectory: "/state",
  });
  assert.deepEqual(summary.sandcastleIgnore, {
    ...sandcastleIgnore,
    summary: describeSandcastleIgnore(sandcastleIgnore),
  });
  assert.match(summary.sandcastleIgnore.summary, /INCOMPLETE/);
  assert.deepEqual(
    describeEndedRun({ state: failedState, stateDirectory: "/state" })
      .sandcastleIgnore,
    {
      outcome: "not-run",
      summary: describeSandcastleIgnore({ outcome: "not-run" }),
    }
  );
});

test("with no worktree on disk the cleanup names no worktree and still deletes the branch", async () => {
  const f = await summaryFixture({ worktreeOnDisk: false });
  try {
    assert.equal(f.summary.worktreePath, null);
    assert.doesNotMatch(f.summary.cleanupCommand, /worktree remove/);
    assert.match(f.summary.cleanupCommand, /branch -D/);
    assert.ok(f.summary.cleanupCommand.includes(f.branch));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

async function cleanupFixture({ removeWorktreeFirst }) {
  const root = await mkdtemp(join(tmpdir(), "factory-cleanup-"));
  const repository = join(root, "repo");
  const branch = "factory/issue-1-x";
  const git = (...args) =>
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
    );
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  git("commit", "-q", "--allow-empty", "-m", "seed");
  const { path } = sandcastleWorktree(repository, branch);
  git("worktree", "add", "-q", "-b", branch, path);
  if (removeWorktreeFirst) {
    await rm(path, { recursive: true, force: true });
    // Git forgets the missing worktree on any prune, so cover the unregistered state too.
    if (removeWorktreeFirst === "pruned") git("worktree", "prune");
  }
  // The operator runs the command printed for the worktree state at that moment.
  const run = () =>
    spawnSync(
      "sh",
      ["-c", sandcastleWorktree(repository, branch).cleanupCommand],
      { encoding: "utf8" }
    );
  const branches = () => git("branch", "--list", branch).trim();
  return { root, run, branches, path, git };
}

for (const state of ["directory removed", "pruned"]) {
  test(`the cleanup command deletes the branch when the worktree is already gone (${state})`, async () => {
    const f = await cleanupFixture({
      removeWorktreeFirst: state === "pruned" ? "pruned" : true,
    });
    try {
      assert.notEqual(f.branches(), "");
      assert.equal(f.run().status, 0);
      assert.equal(f.branches(), "");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("the cleanup command removes a present worktree and tolerates being run twice", async () => {
  const f = await cleanupFixture({ removeWorktreeFirst: false });
  try {
    assert.equal(f.run().status, 0);
    assert.equal(existsSync(f.path), false);
    assert.equal(f.branches(), "");
    assert.equal(f.run().status, 0);
    assert.equal(f.branches(), "");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a fixture run has no worktree to clean up", () => {
  const summary = describeEndedRun({
    state: failedState,
    stateDirectory: "/state",
    options: { runner: "fixture" },
  });
  assert.equal(summary.worktreePath, null);
  assert.equal(summary.cleanupCommand, null);
});

test("the CLI prints phase, error, evidence and writer identity for a failed --no-writers run and exits nonzero", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-output-"));
  try {
    const repository = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repository]);
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ checks: ["true"] })
    );
    execFileSync("git", ["-C", repository, "add", ".factory.json"]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "seed",
    ]);
    const taskPath = join(root, "task.json");
    const stateDirectory = join(root, "state");
    // The fixture has no implementation outcome, so the implementation phase fails.
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "cli-fail",
        input: {},
        outcomes: {},
      })
    );
    const result = spawnSync(
      process.execPath,
      [
        new URL("./cli.mjs", import.meta.url).pathname,
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDirectory,
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(result.status, 0);
    const output = JSON.parse(
      result.stdout.slice(0, result.stdout.indexOf("\n}") + 2)
    );
    assert.equal(output.status, "failed");
    assert.equal(output.phase, "implementation");
    assert.match(output.error, /Fixture has no implementation outcome/);
    assert.equal(output.evidence.length, 1);
    assert.deepEqual(output.writerIdentity, { mode: "none", login: null });
    assert.match(result.stdout, /Writer identity: none/);
    assert.match(result.stderr, /Fixture has no implementation outcome/);
    const saved = JSON.parse(
      await readFile(join(root, "state", "cli-fail.json"), "utf8")
    );
    assert.equal(saved.writerIdentity.mode, "none");
    assert.equal(saved.report.status, "not-published");
    const diagnosticsDirectory = join(
      stateDirectory,
      "diagnostics",
      "cli-fail"
    );
    const lifecyclePath = join(
      diagnosticsDirectory,
      "coordinator-lifecycle.jsonl"
    );
    const lifecycle = (await readFile(lifecyclePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lifecycle.map(({ event }) => event),
      ["run-started", "run-error", "run-ended", "process-exit"]
    );
    assert.equal(new Set(lifecycle.map(({ runId }) => runId)).size, 1);
    assert.equal(lifecycle.at(-1).exitCode, result.status);
    assert.deepEqual(saved.diagnosticsRunIds, [lifecycle[0].runId]);
    assert.equal((await stat(diagnosticsDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(lifecyclePath)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the CLI exits 3 when a run ends needs-human", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-exit-"));
  try {
    const repository = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repository]);
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ checks: ["true"] })
    );
    execFileSync("git", ["-C", repository, "add", ".factory.json"]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "seed",
    ]);
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "cli-question",
        input: {},
        outcomes: {
          implementation: { result: "question", questions: ["Which API?"] },
        },
      })
    );
    const result = spawnSync(
      process.execPath,
      [
        new URL("./cli.mjs", import.meta.url).pathname,
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        join(root, "state"),
      ],
      { encoding: "utf8" }
    );
    assert.match(result.stdout, /"status": "needs-human"/);
    assert.equal(result.status, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A run that failed after its model committed, with or without a published branch.
async function savedCommitFixture({ published }) {
  const root = await mkdtemp(join(tmpdir(), "factory-preserve-"));
  const repository = join(root, "repo");
  const remote = join(root, "remote.git");
  const branch = "factory/issue-39";
  const git = (...args) =>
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
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["init", "-q", "--bare", remote]);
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
    assert.equal(summary.preserveCommand.includes(f.saved), true);
    assert.equal(/push/.test(summary.preserveCommand), false);
    const remoteBefore = execFileSync(
      "git",
      ["-C", f.remote, "rev-parse", f.branch],
      { encoding: "utf8" }
    ).trim();
    assert.equal(
      spawnSync("sh", ["-c", summary.preserveCommand], { encoding: "utf8" })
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
    assert.equal(spawnSync("sh", ["-c", summary.cleanupCommand]).status, 0);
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
      spawnSync("sh", ["-c", f.summary.preserveCommand], { encoding: "utf8" })
        .status,
      0
    );
    assert.equal(spawnSync("sh", ["-c", f.summary.cleanupCommand]).status, 0);
    assert.equal(f.git("branch", "--list", f.branch), "");
    assert.equal(f.git("rev-parse", f.savedBranch), f.saved);
    assert.equal(/push/.test(f.summary.preserveCommand), false);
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

// The ended state of an implementation run whose result block was still invalid after the resume, with the model's
// commit kept on the local task branch (`published`: the remote already holds it).
function invalidResultSummary({ head, published = false }) {
  const state = {
    taskId: "dry-run",
    status: "needs-human",
    reasonKind: "invalid-result",
    reason:
      "The implementation phase's <factory-result> block was still invalid after the resume: Unexpected token",
    currentPhase: "finished",
    history: [
      {
        phase: "implementation",
        status: "invalid-result",
        modelWork: head ? { head } : undefined,
        evidence: [
          { path: "evidence/dry-run/implementation-attempt-001-a.json" },
          { path: "evidence/dry-run/implementation-attempt-001-b.json" },
        ],
      },
      {
        phase: "checks",
        status: "completed",
        evidence: [{ path: "evidence/dry-run/checks-attempt-001-c.json" }],
      },
    ],
    ...(published
      ? { publication: { branch: "factory/x", commit: head } }
      : {}),
  };
  return describeEndedRun({
    state,
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
  });
}

test("an invalid-result end exits 3, names the phase, the error and the invalid phase's evidence, and prints the preserve command", () => {
  const head = "3".repeat(40);
  const summary = invalidResultSummary({ head });
  assert.equal(exitCodeForStatus(summary.status), 3);
  assert.equal(summary.phase, "implementation");
  assert.match(
    summary.error,
    /still invalid after the resume: Unexpected token/
  );
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/implementation-attempt-001-a.json",
    "/state/evidence/dry-run/implementation-attempt-001-b.json",
  ]);
  assert.equal(
    summary.preserveCommand,
    `git -C '/work/repo' branch 'factory/issue-37-saved-3333333' '${head}'`
  );
});

test("an invalid-result end prints no preserve command for a head the remote holds, or when the head did not move", () => {
  const head = "3".repeat(40);
  assert.equal(
    invalidResultSummary({ head, published: true }).preserveCommand,
    null
  );
  assert.equal(invalidResultSummary({}).preserveCommand, null);
});

// The ended state of a review whose result block was still invalid after the resume.
function unreadableReviewSummary({ head, pullRequest = true }) {
  const reviewed = "3".repeat(40);
  const state = {
    taskId: "dry-run",
    status: head ? "needs-human" : "human-review",
    ...(head
      ? {
          reasonKind: "invalid-result",
          reason:
            "The review phase's <factory-result> block was still invalid after the resume: Unexpected token",
        }
      : {}),
    currentPhase: "finished",
    unreadableReview: {
      error: "Unexpected token",
      comment: pullRequest ? { status: "posted" } : { status: "skipped" },
    },
    ...(pullRequest
      ? {
          publication: {
            branch: "factory/dry-run",
            commit: reviewed,
            pullRequest: { number: 7, draft: true },
          },
        }
      : {}),
    history: [
      {
        phase: "review",
        status: "invalid-result",
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: { error: "Unexpected token" },
        evidence: [
          { path: "evidence/dry-run/review-attempt-001-a.json" },
          { path: "evidence/dry-run/review-attempt-001-b.json" },
        ],
      },
    ],
  };
  return describeEndedRun({
    state,
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
  });
}

test("an unreadable review with a reviewer commit exits 3, names the review phase, the error and its evidence, and prints the preserve command", () => {
  const head = "5".repeat(40);
  const summary = unreadableReviewSummary({ head });
  assert.equal(exitCodeForStatus(summary.status), 3);
  assert.equal(summary.phase, "review");
  assert.match(
    summary.error,
    /review phase's <factory-result> block was still invalid after the resume: Unexpected token/
  );
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/review-attempt-001-a.json",
    "/state/evidence/dry-run/review-attempt-001-b.json",
  ]);
  assert.equal(
    summary.preserveCommand,
    `git -C '/work/repo' branch 'factory/issue-37-saved-5555555' '${head}'`
  );
  assert.equal(summary.note, null);
});

test("an unreadable review with no reviewer commit exits 0, carries the unreadable-review note and has nothing to preserve", () => {
  const summary = unreadableReviewSummary({});
  assert.equal(exitCodeForStatus(summary.status), 0);
  assert.equal(summary.phase, "review");
  assert.match(
    summary.note,
    /^review result unreadable; raw review posted on the PR; PR left draft\. Exit 0 here does not mean the PR is ready\.$/
  );
  assert.match(summary.error, /Unexpected token/);
  assert.equal(summary.preserveCommand, null);
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/review-attempt-001-a.json",
    "/state/evidence/dry-run/review-attempt-001-b.json",
  ]);
});

test("the unreadable-review note says there is no PR when none exists, and no ordinary end carries a note", () => {
  assert.match(
    unreadableReviewSummary({ pullRequest: false }).note,
    /review result unreadable; there is no PR/
  );
  assert.equal(invalidResultSummary({ head: "3".repeat(40) }).note, null);
});
