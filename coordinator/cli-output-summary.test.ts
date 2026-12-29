// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeEndedRun as describeEndedRunInferred,
  sandcastleWorktree,
} from "./cli-output.ts";
import { describeSandboxHooks } from "./sandbox-hooks.ts";
import { describeSandcastleIgnore } from "./sandcastle-ignore.ts";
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
    [],
  );
});

// A run repository directory, with Sandcastle's managed worktree directory present or not.
async function summaryFixture({ worktreeOnDisk }: { worktreeOnDisk: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "factory-summary-"));
  const branch = "factory/issue-217-dry";
  const { path } = sandcastleWorktree(root, branch);
  if (worktreeOnDisk) await mkdir(path, { recursive: true });
  const summary = describeEndedRun({
    state: { ...failedState, runRepository: { repositoryPath: root } },
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: join(root, "source"),
      branch,
    },
  });
  return { root, path, branch, summary };
}

test("a failed sandcastle run names the phase, error, evidence, retained worktree and exact cleanup command", async () => {
  const f = await summaryFixture({ worktreeOnDisk: true });
  try {
    const { summary } = f;
    assert.equal(summary.phase, "implementation");
    assert.match(summary.error!, /preflight probe/);
    assert.deepEqual(summary.evidence, [
      "/state/evidence/dry-run/implementation-attempt-001-x.json",
    ]);
    assert.equal(summary.worktreePath, f.path);
    assert.match(summary.cleanupCommand!, /worktree remove --force/);
    assert.match(summary.cleanupCommand!, /branch -D/);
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
    },
  );
});

test("with no worktree on disk the cleanup names no worktree and still deletes the branch", async () => {
  const f = await summaryFixture({ worktreeOnDisk: false });
  try {
    assert.equal(f.summary.worktreePath, null);
    assert.doesNotMatch(f.summary.cleanupCommand!, /worktree remove/);
    assert.match(f.summary.cleanupCommand!, /branch -D/);
    assert.ok(f.summary.cleanupCommand!.includes(f.branch));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

async function cleanupFixture({
  removeWorktreeFirst,
}: {
  removeWorktreeFirst: boolean | "pruned";
}) {
  const root = await mkdtemp(join(tmpdir(), "factory-cleanup-"));
  const repository = join(root, "repo");
  const branch = "factory/issue-1-x";
  createScratchRepo(repository);
  git(repository, "commit", "-q", "--allow-empty", "-m", "seed");
  const { path } = sandcastleWorktree(repository, branch);
  git(repository, "worktree", "add", "-q", "-b", branch, path);
  if (removeWorktreeFirst) {
    await rm(path, { recursive: true, force: true });
    // Git forgets the missing worktree on any prune, so cover the unregistered state too.
    if (removeWorktreeFirst === "pruned") git(repository, "worktree", "prune");
  }
  // The operator runs the command printed for the worktree state at that moment.
  const run = () =>
    spawnSync(
      "sh",
      ["-c", sandcastleWorktree(repository, branch).cleanupCommand],
      { encoding: "utf8" },
    );
  const branches = () => git(repository, "branch", "--list", branch);
  return { root, run, branches, path };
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

test("the ended-run summary's blocker is the end's own, and the implementation's only for a record without the field", () => {
  interface Blockers {
    reasonKind: "blocked" | "question";
    blocker?: string | null;
    implementationReport?: { blocker: string };
  }
  const ended = { taskId: "blocked-task", status: "needs-human" };
  const blockerOf = (state: Blockers): unknown =>
    describeEndedRun({ state: { ...ended, ...state }, stateDirectory: "/s" })
      .blocker;
  const implementationReport = { blocker: "Implementation blocker." };
  for (const reasonKind of ["blocked", "question"] as const)
    assert.equal(
      blockerOf({
        reasonKind,
        blocker: "Correction blocker.",
        implementationReport,
      }),
      "Correction blocker.",
      reasonKind,
    );
  // A question that gave no blocker saves null, which is not replaced by an earlier phase's blocker.
  assert.equal(
    blockerOf({ reasonKind: "question", blocker: null, implementationReport }),
    null,
  );
  // A record saved before ends kept their own blocker has no field.
  assert.equal(
    blockerOf({ reasonKind: "question", implementationReport }),
    "Implementation blocker.",
  );
  assert.equal(blockerOf({ reasonKind: "question" }), null);
});

test("status reports the diagnostics of the labels written to the pull request a run published", () => {
  const described = describeEndedRun({
    state: {
      taskId: "t",
      status: "human-review",
      activity: {
        label: "agent:in-progress",
        policy: "enabled",
        attempt: "a",
        sync: { operation: "remove", status: "confirmed" },
        pullRequestSync: { operation: "remove", status: "failed" },
        pullRequestAttentionSync: { operation: "add", status: "failed" },
      },
    },
    stateDirectory: "/state",
  });
  assert.deepEqual(described.activity?.pullRequestSync, {
    operation: "remove",
    status: "failed",
  });
  assert.deepEqual(described.activity?.pullRequestAttentionSync, {
    operation: "add",
    status: "failed",
  });
});

test("an ended run's summary lists only the evidence items that name a file", () => {
  const summary = describeEndedRun({
    state: {
      ...failedState,
      history: [
        {
          phase: "implementation",
          status: "failed",
          evidence: [
            { path: "evidence/dry-run/implementation-attempt-001-x.json" },
            {},
            { path: 3 },
            null,
            "evidence/text.json",
          ],
        },
      ],
    },
    stateDirectory: "/state",
  });
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/implementation-attempt-001-x.json",
  ]);
});
