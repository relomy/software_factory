// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import {
  realGitRunner,
  sourceWithGeneratedHooks,
} from "./sandcastle-runner-native-fixtures.ts";
import { task } from "./sandcastle-runner-fixtures.ts";

test("a setup that leaves unignored changes is refused as a non-retryable failure and its worktree and branch are discarded", async () => {
  const {
    fixture: testFixture,
    runner,
    worktreePath,
    sourceGit,
  } = await realGitRunner({
    setup: ["touch setup.marker"],
  });
  try {
    await assert.rejects(runner.run("implementation", {}), (error) => {
      assert.match(error.message, /Setup left uncommitted changes/);
      return true;
    });
    assert.equal(runner.taskSandboxes, undefined);
    await assert.rejects(stat(worktreePath), { code: "ENOENT" });
    assert.equal(sourceGit("branch", "--list", "factory/native-test"), "");
    // Count the entries, not the text: the main worktree's own path may contain "worktree".
    assert.equal(
      sourceGit("worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
      1,
    );
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("a setup whose output is gitignored leaves the worktree and branch in place", async () => {
  const {
    fixture: testFixture,
    runner,
    worktreePath,
    sourceGit,
  } = await realGitRunner({
    setup: [
      'touch ignored.marker && echo ignored.marker >> "$(git rev-parse --git-path info/exclude)"',
    ],
  });
  try {
    // The exclude file of a linked worktree lives in the common git dir.
    await runner.open();
    assert.ok((await stat(worktreePath)).isDirectory());
    assert.match(
      sourceGit("branch", "--list", "factory/native-test"),
      /native-test/,
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("the generated hooks reach the task worktree before setup runs, and the outcome is recorded and handed to the run, with no warning", async (t) => {
  const warn = t.mock.method(console, "error", () => {});
  const {
    fixture: testFixture,
    runner,
    worktreePath,
  } = await realGitRunner({
    // Fails unless the host copied the hooks before setup.
    setup: ["test -x .husky/_/pre-commit"],
  });
  try {
    await sourceWithGeneratedHooks(testFixture);
    const outcomes = [];
    await runner.open(undefined, testFixture.head, {
      recordSandboxHooks: async (outcome) => outcomes.push(outcome),
    });
    const expected = {
      outcome: "copied",
      directory: ".husky/_",
      files: 1,
    };
    assert.deepEqual(outcomes, [expected]);
    assert.deepEqual(
      warn.mock.calls.filter((call) =>
        call.arguments.join(" ").includes("Git hooks"),
      ),
      [],
    );
    assert.ok((await stat(join(worktreePath, ".husky/_/pre-commit"))).isFile()); // oxlint-disable-line standards/no-untracked-test-input -- the fixture generates this `.husky/_` in its own temporary tree
    const [diagnostic] = (
      await readdir(join(testFixture.root, "diagnostics"))
    ).filter((name) => name.includes("sandbox-hooks"));
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(testFixture.root, "diagnostics", diagnostic),
          "utf8",
        ),
      ),
      { taskId: task.id, ...expected },
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("the source checkout gets a self-ignoring .sandcastle/.gitignore before the first worktree, and the outcome is recorded and diagnosed", async () => {
  let ignoreFile;
  let existedAtWorktree;
  const { fixture: testFixture, runner } = await realGitRunner({
    setup: [],
    beforeWorktree: async () => {
      existedAtWorktree = await stat(ignoreFile).then(
        () => true,
        () => false,
      );
    },
  });
  try {
    ignoreFile = join(testFixture.source, ".sandcastle", ".gitignore");
    const outcomes = [];
    await runner.open(undefined, testFixture.head, {
      recordSandcastleIgnore: async (outcome) => outcomes.push(outcome),
    });
    assert.equal(existedAtWorktree, true);
    assert.deepEqual(outcomes, [{ outcome: "created" }]);
    assert.equal(
      await readFile(ignoreFile, "utf8"),
      ".gitignore\n.env\nlogs/\nworktrees/\n",
    );
    const [diagnostic] = (
      await readdir(join(testFixture.root, "diagnostics"))
    ).filter((name) => name.includes("sandcastle-ignore"));
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(testFixture.root, "diagnostics", diagnostic),
          "utf8",
        ),
      ),
      { taskId: task.id, outcome: "created" },
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("hooks that are configured but absent from the source are recorded as unavailable and warned about on stderr, and the run still opens", async (t) => {
  const warn = t.mock.method(console, "error", () => {});
  const { fixture: testFixture, runner } = await realGitRunner({ setup: [] });
  try {
    execFileSync(
      "git",
      ["-C", testFixture.source, "config", "core.hooksPath", ".husky/_"],
      { stdio: "ignore" },
    );
    const outcomes = [];
    await runner.open(undefined, testFixture.head, {
      recordSandboxHooks: async (outcome) => outcomes.push(outcome),
    });
    assert.equal(outcomes[0].outcome, "unavailable");
    assert.match(outcomes[0].reason, /does not exist in the source checkout/);
    const warnings = warn.mock.calls
      .map((call) => call.arguments.join(" "))
      .filter((line) => line.includes("UNAVAILABLE"));
    assert.deepEqual(warnings, [describeSandboxHooks(outcomes[0])]);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});
