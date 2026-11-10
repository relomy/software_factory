import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeEndedRun } from "./cli-output.mjs";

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

test("a failed sandcastle run names the phase, error, evidence, worktree and exact cleanup command", () => {
  const summary = describeEndedRun({
    state: failedState,
    stateDirectory: "/state",
    options: {
      runner: "sandcastle",
      repositoryPath: "/repos/app",
      branch: "factory/issue-217-dry",
    },
  });
  assert.equal(summary.phase, "implementation");
  assert.match(summary.error, /preflight probe/);
  assert.deepEqual(summary.evidence, [
    "/state/evidence/dry-run/implementation-attempt-001-x.json",
  ]);
  assert.equal(
    summary.worktreePath,
    "/repos/app/.sandcastle/worktrees/factory-issue-217-dry"
  );
  assert.equal(
    summary.cleanupCommand,
    "git -C '/repos/app' worktree remove --force '/repos/app/.sandcastle/worktrees/factory-issue-217-dry' && git -C '/repos/app' branch -D 'factory/issue-217-dry'"
  );
  assert.deepEqual(summary.writerIdentity, { mode: "none", login: null });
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
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "seed",
    ]);
    const taskPath = join(root, "task.json");
    // The fixture has no implementation outcome, so the implementation phase fails.
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "cli-fail",
        input: { specRevision: "2".repeat(40) },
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
        join(root, "state"),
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
