// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import {
  ensureLocalBranch,
  SandcastlePhaseRunner,
} from "./sandcastle-runner.mjs";
import {
  nativeFixture,
  nativeRunner,
} from "./sandcastle-runner-native-fixtures.mjs";
import { runnerWith, task } from "./sandcastle-runner-fixtures.mjs";

test("missing runner arguments describe provider-specific authentication", () => {
  const options = {
    task,
    modelSelection: { provider: "claude", model: "sonnet" },
  };
  assert.throws(
    () => new SandcastlePhaseRunner(options),
    (error) => {
      assert.match(error.message, /--repo/);
      assert.match(error.message, /Codex.*--codex-home/);
      assert.match(error.message, /Claude.*--claude-token-file/);
      return true;
    }
  );
});

test("an Explore runner refuses implementation phases before opening a sandbox", async () => {
  const runner = new SandcastlePhaseRunner({
    task,
    repositoryPath: "/unused",
    branch: "factory/explore-test",
    model: "fixture",
    codexHome: "/unused/auth",
    checks: [],
    exploration: true,
    diagnosticsDirectory: "/unused/diagnostics",
    cacheDirectory: "/unused/cache",
    runtimeDirectory: "/unused/runtime",
  });
  await assert.rejects(
    runner.run("implementation", {}),
    /Explore runner only supports exploration/
  );
});

test("task repository setup accepts the local branch created by clone --no-checkout", async () => {
  const repositoryPath = await mkdtemp(join(tmpdir(), "factory-branch-test-"));
  try {
    execFileSync("git", [
      "init",
      "--quiet",
      "--initial-branch=main",
      repositoryPath,
    ]);
    execFileSync("git", [
      "-C",
      repositoryPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "seed",
    ]);
    const head = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main"],
      { encoding: "utf8" }
    ).trim();
    execFileSync("git", [
      "-C",
      repositoryPath,
      "update-ref",
      "refs/remotes/origin/main",
      head,
    ]);

    assert.doesNotThrow(() => ensureLocalBranch("git", repositoryPath, "main"));
    assert.equal(
      execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], {
        encoding: "utf8",
      }).trim(),
      head
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("task branch creation starts at the pinned base and rejects a reused branch at another head", async () => {
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "factory-pinned-branch-test-")
  );
  try {
    execFileSync("git", [
      "init",
      "--quiet",
      "--initial-branch=main",
      repositoryPath,
    ]);
    execFileSync("git", [
      "-C",
      repositoryPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "seed",
    ]);
    const baseHead = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main"],
      { encoding: "utf8" }
    ).trim();

    assert.doesNotThrow(() =>
      ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead)
    );
    assert.equal(
      execFileSync(
        "git",
        ["-C", repositoryPath, "rev-parse", "factory/task-123"],
        { encoding: "utf8" }
      ).trim(),
      baseHead
    );
    const tree = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main^{tree}"],
      { encoding: "utf8" }
    ).trim();
    const advancedHead = execFileSync(
      "git",
      [
        "-C",
        repositoryPath,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        tree,
        "-p",
        baseHead,
        "-m",
        "advance task branch",
      ],
      { encoding: "utf8" }
    ).trim();
    execFileSync("git", [
      "-C",
      repositoryPath,
      "update-ref",
      "refs/heads/factory/task-123",
      advancedHead,
    ]);
    assert.throws(
      () =>
        ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead),
      /expected pinned base/
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("runner cleanup keeps rejecting after a worktree close failure", async () => {
  const testFixture = await nativeFixture();
  try {
    let failed = false;
    const runner = runnerWith({
      task: { ...task, input: { head: testFixture.head } },
      repositoryPath: testFixture.source,
      codexHome: testFixture.codexHome,
      diagnosticsDirectory: join(testFixture.root, "diagnostics"),
      cacheDirectory: join(testFixture.root, "cache"),
      runtimeDirectory: join(testFixture.root, "runtime"),
      resolveGitTool: () =>
        execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim(),
      sandboxProvider: (options) => ({ provider: "fixture-seatbelt", options }),
      createWorktreeImpl: async () => ({
        async createSandbox() {
          return {
            async exec(command) {
              const stdout =
                command === "git rev-parse HEAD"
                  ? testFixture.head
                  : command.startsWith("git status")
                    ? ""
                    : "[]";
              return { exitCode: 0, stdout, stderr: "" };
            },
            async close() {},
          };
        },
        async close() {
          if (!failed) {
            failed = true;
            throw new Error("native close failed");
          }
        },
      }),
    })();
    await runner.open();
    await assert.rejects(runner.close(), /native close failed/);
    await assert.rejects(runner.close(), /native close failed/);
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("setup commands must be non-blank strings", () => {
  for (const setup of [[""], ["npm ci", "   "], [42], "npm ci"])
    assert.throws(
      runnerWith({ setup }),
      /setup commands must be non-blank strings/,
      JSON.stringify(setup)
    );
  assert.doesNotThrow(runnerWith({ setup: ["npm ci"] }));
});

// A sandbox whose setup command result can change between attempts, to show setup re-running on each attempt.
function checksSetupSandbox(testFixture) {
  const sandbox = {
    commands: [],
    setupExit: 0,
    setupStdout: "",
    async exec(command) {
      if (command === "git rev-parse HEAD")
        return { exitCode: 0, stdout: `${testFixture.head}\n`, stderr: "" };
      if (command.startsWith("git status"))
        return { exitCode: 0, stdout: "", stderr: "" };
      if (command.startsWith("node -e"))
        return { exitCode: 0, stdout: "[]", stderr: "" };
      sandbox.commands.push(command);
      return command === "npm ci"
        ? {
            exitCode: sandbox.setupExit,
            stdout: sandbox.setupStdout,
            stderr: "",
          }
        : { exitCode: 0, stdout: "", stderr: "" };
    },
    async close() {},
  };
  return sandbox;
}

async function setupRunner(testFixture, sandbox, { commandTimeoutMs } = {}) {
  const runner = nativeRunner(testFixture, async () => sandbox, [], {
    setup: ["npm ci"],
  });
  if (commandTimeoutMs) runner.commandTimeoutMs = commandTimeoutMs;
  // Check temp dirs are a Seatbelt concern with their own tests; the checks phase only needs a writable root.
  runner.prepareCheckEnvironment = async () => tmpdir();
  await runner.open();
  sandbox.commands.length = 0;
  return runner;
}

test("fixture: a checks attempt re-runs setup in its own sandbox first, so a correction's new head is set up again", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    const context = { currentHead: testFixture.head };
    assert.equal(
      (await runner.run("checks", { ...context, checkAttempt: 1 })).result,
      "passed"
    );
    assert.equal(
      (await runner.run("checks", { ...context, checkAttempt: 2 })).result,
      "passed"
    );
    assert.deepEqual(
      sandbox.commands.map((command) => command.replace(/^TMPDIR=\S+ /, "")),
      ["npm ci", "true", "npm ci", "true"]
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup at head is a failed checks result with a `setup` finding and no check command run", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    sandbox.setupExit = 5;
    sandbox.setupStdout = "lockfile out of date";
    const result = await runner.run("checks", {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, [
      "setup exited with code 5: npm ci\nlockfile out of date",
    ]);
    assert.deepEqual(sandbox.commands, ["npm ci"]);
    // The next attempt (after a correction) sets up again, and passes.
    sandbox.setupExit = 0;
    const retry = await runner.run("checks", {
      currentHead: testFixture.head,
      checkAttempt: 2,
    });
    assert.equal(retry.result, "passed");
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a setup that times out in the checks sandbox is a `setup` finding that says whether any output was captured", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox, {
      commandTimeoutMs: 5,
    });
    const exec = sandbox.exec;
    sandbox.exec = (command, options) => {
      if (command !== "npm ci") return exec(command, options);
      options?.onLine("fetching packages");
      return new Promise(() => {});
    };
    const result = await runner.run("checks", {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.match(
      result.findings[0],
      /^setup timed out after 5ms: npm ci\nfetching packages$/
    );
    assert.equal(result.setupFailure.timedOut, true);
    assert.equal(result.setupFailure.timeoutMs, 5);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a setup that times out before printing anything says no output was captured", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox, {
      commandTimeoutMs: 5,
    });
    const exec = sandbox.exec;
    sandbox.exec = (command, options) =>
      command === "npm ci" ? new Promise(() => {}) : exec(command, options);
    const result = await runner.run("checks", {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, [
      "setup timed out after 5ms: npm ci\n(no output was captured)",
    ]);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup in the baseline sandbox is a `setup` finding too", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    sandbox.setupExit = 1;
    const result = await runner.run("checks", {
      baseline: true,
      head: testFixture.head,
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.match(result.findings[0], /^setup exited with code 1: npm ci/);
    assert.equal(result.setupFailure.command, "npm ci");
    assert.equal(result.setupFailure.exitCode, 1);
    assert.equal(result.setupFailure.timedOut, false);
    assert.ok(sandbox.commands.every((command) => command === "npm ci"));
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

// A real git worktree and a sandbox that really runs commands in it, so what setup leaves behind is real.
// Like Sandcastle, closing leaves the worktree (and its branch) in place.
async function realGitRunner({ setup }) {
  const testFixture = await nativeFixture();
  const worktreePath = join(testFixture.root, "worktree");
  const sandbox = {
    async exec(command) {
      const result = spawnSync("sh", ["-c", command], {
        cwd: worktreePath,
        encoding: "utf8",
      });
      return {
        exitCode: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    async close() {},
  };
  const runner = nativeRunner(testFixture, async () => sandbox, [], { setup });
  runner.createWorktree = async () => {
    execFileSync(
      "git",
      [
        "-C",
        testFixture.source,
        "worktree",
        "add",
        worktreePath,
        "factory/native-test",
      ],
      { stdio: "ignore" }
    );
    return {
      worktreePath,
      createSandbox: async () => sandbox,
      close: async () => {},
    };
  };
  const sourceGit = (...args) =>
    execFileSync("git", ["-C", testFixture.source, ...args], {
      encoding: "utf8",
    });
  return { fixture: testFixture, runner, worktreePath, sourceGit };
}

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
    assert.doesNotMatch(sourceGit("worktree", "list"), /worktree/);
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
      /native-test/
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

// The source's hooks directory is generated and ignored, as husky's is: only the host run of husky created it.
async function sourceWithGeneratedHooks(testFixture) {
  const sourceGit = (...args) =>
    execFileSync("git", ["-C", testFixture.source, ...args], {
      encoding: "utf8",
    });
  await mkdir(join(testFixture.source, ".husky/_"), { recursive: true });
  await writeFile(
    join(testFixture.source, ".husky/_/pre-commit"),
    "#!/bin/sh\n",
    {
      mode: 0o755,
    }
  );
  await writeFile(
    join(testFixture.source, ".git/info/exclude"),
    ".husky/_\n",
    "utf8"
  );
  sourceGit("config", "core.hooksPath", ".husky/_");
}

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
        call.arguments.join(" ").includes("Git hooks")
      ),
      []
    );
    assert.ok((await stat(join(worktreePath, ".husky/_/pre-commit"))).isFile());
    const [diagnostic] = (
      await readdir(join(testFixture.root, "diagnostics"))
    ).filter((name) => name.includes("sandbox-hooks"));
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(testFixture.root, "diagnostics", diagnostic),
          "utf8"
        )
      ),
      { taskId: task.id, ...expected }
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("the source checkout gets a self-ignoring .sandcastle/.gitignore before the first worktree, and the outcome is recorded and diagnosed", async () => {
  const { fixture: testFixture, runner } = await realGitRunner({ setup: [] });
  try {
    const ignoreFile = join(testFixture.source, ".sandcastle", ".gitignore");
    const createWorktree = runner.createWorktree;
    let existedAtWorktree;
    runner.createWorktree = async (...args) => {
      existedAtWorktree = await stat(ignoreFile).then(
        () => true,
        () => false
      );
      return createWorktree(...args);
    };
    const outcomes = [];
    await runner.open(undefined, testFixture.head, {
      recordSandcastleIgnore: async (outcome) => outcomes.push(outcome),
    });
    assert.equal(existedAtWorktree, true);
    assert.deepEqual(outcomes, [{ outcome: "created" }]);
    assert.equal(
      await readFile(ignoreFile, "utf8"),
      ".gitignore\n.env\nlogs/\nworktrees/\n"
    );
    const [diagnostic] = (
      await readdir(join(testFixture.root, "diagnostics"))
    ).filter((name) => name.includes("sandcastle-ignore"));
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(testFixture.root, "diagnostics", diagnostic),
          "utf8"
        )
      ),
      { taskId: task.id, outcome: "created" }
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
      { stdio: "ignore" }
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
