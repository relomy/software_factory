// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import type { WorkspaceRecord } from "./run-task-types.ts";
import { describeSandboxHooks } from "./sandbox-hooks.ts";
import type { HooksResult } from "./sandbox-hooks.ts";
import { asString } from "./sandcastle-runner-turn-fixtures.ts";
import {
  realGitRunner,
  sourceWithGeneratedHooks,
} from "./sandcastle-runner-native-fixtures.ts";
import { task } from "./sandcastle-runner-fixtures.ts";

const isHooksResult = (value: unknown): value is HooksResult =>
  isRecord(value) && typeof value.outcome === "string";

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
    await assert.rejects(
      runner.run("implementation", {
        observation: () => {},
        recordSourceGitNotes: () => {},
      }),
      (error: Error) => {
        assert.match(error.message, /Setup left uncommitted changes/);
        return true;
      },
    );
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
    const outcomes: unknown[] = [];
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
      readJson(
        await readFile(
          join(testFixture.root, "diagnostics", asString(diagnostic)),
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
  let ignoreFile!: string;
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
    const outcomes: unknown[] = [];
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
      readJson(
        await readFile(
          join(testFixture.root, "diagnostics", asString(diagnostic)),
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
    const outcomes: unknown[] = [];
    await runner.open(undefined, testFixture.head, {
      recordSandboxHooks: async (outcome) => outcomes.push(outcome),
    });
    const [hooks] = outcomes;
    assert.ok(isHooksResult(hooks));
    assert.equal(hooks.outcome, "unavailable");
    assert.ok(hooks.reason);
    assert.match(hooks.reason, /does not exist in the source checkout/);
    const warnings = warn.mock.calls
      .map((call) => call.arguments.join(" "))
      .filter((line) => line.includes("UNAVAILABLE"));
    assert.deepEqual(warnings, [describeSandboxHooks(hooks)]);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

const reuseCases = [
  {
    name: "a fresh worktree",
    reuse: false,
    logs: [],
    fetchWarning: "not-seen",
  },
  {
    name: "a reused worktree",
    reuse: true,
    logs: [],
    fetchWarning: "not-seen",
  },
  {
    name: "a reused worktree after a failed fetch",
    reuse: true,
    logs: [
      "Could not fetch from origin (reusing worktree at /x as-is, branch 'b')",
    ],
    fetchWarning: "seen",
  },
  {
    name: "a fresh worktree whose log line carries colour codes",
    reuse: false,
    logs: [
      "\u001b[33mCould not fetch from origin (reusing worktree at /x as-is, branch 'b')\u001b[0m",
    ],
    fetchWarning: "seen",
  },
  {
    name: "a reused worktree whose warning follows other text",
    reuse: true,
    logs: [
      "[sandcastle] Could not fetch from origin (reusing worktree at /x as-is, branch 'b')",
    ],
    fetchWarning: "seen",
  },
];

for (const { name, reuse, logs, fetchWarning } of reuseCases)
  test(`opening ${name} records whether it was reused, the head it found and the fetch`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const {
      fixture: testFixture,
      runner,
      worktreePath,
      sourceGit,
    } = await realGitRunner({ setup: [], logs });
    try {
      if (reuse)
        sourceGit(
          "worktree",
          "add",
          "-b",
          "factory/native-test",
          worktreePath,
          testFixture.head,
        );
      const recorded: WorkspaceRecord[] = [];
      await runner.open(undefined, testFixture.head, {
        recordWorkspace: async (workspace) => recorded.push(workspace),
      });
      assert.deepEqual(recorded, [
        {
          kind: reuse ? "reused" : "fresh",
          foundHead: reuse ? testFixture.head : null,
          expectedHead: testFixture.head,
          fetchWarning,
        },
      ]);
      // The log line still reaches the console: the run is unchanged.
      assert.equal(
        log.mock.calls.filter((call) =>
          String(call.arguments[0]).includes("Could not fetch"),
        ).length,
        logs.length,
      );
      await runner.close();
    } finally {
      await rm(testFixture.root, { recursive: true, force: true });
    }
  });

test("a worktree request that throws still records what was known, and the error propagates unchanged", async (t) => {
  t.mock.method(console, "log", () => {});
  const failure = new Error("worktree creation failed");
  const {
    fixture: testFixture,
    runner,
    worktreePath,
    sourceGit,
  } = await realGitRunner({
    setup: [],
    logs: ["Could not fetch from origin (reusing worktree at /x as-is)"],
    failure,
  });
  try {
    sourceGit(
      "worktree",
      "add",
      "-b",
      "factory/native-test",
      worktreePath,
      testFixture.head,
    );
    const recorded: WorkspaceRecord[] = [];
    await assert.rejects(
      runner.open(undefined, testFixture.head, {
        recordWorkspace: async (workspace) => recorded.push(workspace),
      }),
      (error: Error) => error === failure,
    );
    assert.deepEqual(recorded, [
      {
        kind: "reused",
        foundHead: testFixture.head,
        expectedHead: testFixture.head,
        fetchWarning: "seen",
      },
    ]);
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("only a worktree on exactly the task branch counts as reused, not one on a branch it prefixes", async (t) => {
  t.mock.method(console, "log", () => {});
  const {
    fixture: testFixture,
    runner,
    sourceGit,
  } = await realGitRunner({
    setup: [],
  });
  try {
    sourceGit(
      "worktree",
      "add",
      "-b",
      "factory/native-test-2",
      join(testFixture.root, "other-worktree"),
      testFixture.head,
    );
    const recorded: WorkspaceRecord[] = [];
    await runner.open(undefined, testFixture.head, {
      recordWorkspace: async (workspace) => recorded.push(workspace),
    });
    assert.equal(recorded.length, 1);
    const [workspace] = recorded;
    assert.ok(workspace);
    assert.equal(workspace.kind, "fresh");
    assert.equal(workspace.foundHead, null);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("the installed Sandcastle still words the failed-fetch warning the way the factory matches it", async () => {
  const dist = new URL(
    "./node_modules/@ai-hero/sandcastle/dist/",
    import.meta.url,
  );
  const sources = await Promise.all(
    (await readdir(dist))
      .filter((name) => name.endsWith(".js"))
      .map((name) => readFile(new URL(name, dist), "utf8")),
  );
  assert.ok(
    sources.some((source) => source.includes("Could not fetch from origin")),
    "Sandcastle no longer logs 'Could not fetch from origin'; update FETCH_FAILED in workspace-reuse.ts",
  );
});
