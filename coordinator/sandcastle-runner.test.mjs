// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { runExploreCommand } from "./explore.mjs";
import { InvalidResultError } from "./invalid-result-error.mjs";
import { buildPhasePrompt } from "./prompts.mjs";
import { createIssueReporter } from "./report.mjs";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import {
  ensureLocalBranch,
  nativeSandboxOptions,
  resolveCommandLineToolsGit,
  SandcastlePhaseRunner,
} from "./sandcastle-runner.mjs";

const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40) },
};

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

test("each deterministic check attempt writes distinct diagnostic files", async () => {
  const runner = new SandcastlePhaseRunner({
    task,
    repositoryPath: "/repo",
    branch: "factory/check-test",
    model: "gpt-6-luna",
    codexHome: "/task/codex-home",
    checks: ["npm test"],
    diagnosticsDirectory: "/task/diagnostics",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  const written = [];
  withoutGuard(runner);
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({
    exitCode: 0,
    stdout: "passed",
    stderr: "",
  });
  runner.writeDiagnostic = async (name) => written.push(name);

  const first = await runner.run("checks", { checkAttempt: 1 });
  const second = await runner.run("checks", { checkAttempt: 2 });

  assert.deepEqual(first.diagnostics, [
    "check-attempt-001-check-01.stdout",
    "check-attempt-001-check-01.stderr",
  ]);
  assert.deepEqual(second.diagnostics, [
    "check-attempt-002-check-01.stdout",
    "check-attempt-002-check-01.stderr",
  ]);
  assert.equal(new Set(written).size, 4);
});

test("each check runs under a 5-minute limit", async () => {
  const runner = makeRunner();
  const limits = [];
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async () => {};
  runner.execWithDeadline = async (_command, milliseconds) => {
    limits.push(milliseconds);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  await runner.run("checks", { checkAttempt: 1 });
  assert.deepEqual(limits, [5 * 60 * 1000]);
});

test("timed out checks retain streamed stdout while the sandbox closes", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  runner.execWithDeadline = (command, _milliseconds, signal, sandbox) =>
    SandcastlePhaseRunner.prototype.execWithDeadline.call(
      runner,
      command,
      5,
      signal,
      sandbox
    );
  useSandbox(runner, {
    exec: async (_command, { onLine }) => {
      onLine("partial output before timeout");
      return new Promise(() => {});
    },
    close: async () => {},
  });
  await assert.rejects(
    runner.run("checks", { checkAttempt: 2, currentHead: "b".repeat(40) }),
    (error) => {
      assert.deepEqual(error.diagnostics, [
        "check-attempt-002-check-01.stdout",
        "check-attempt-002-check-01.error.json",
      ]);
      assert.match(error.message, /5-minute limit/);
      return true;
    }
  );
  assert.equal(
    written.get("check-attempt-002-check-01.stdout"),
    "partial output before timeout"
  );
  assert.deepEqual(
    JSON.parse(written.get("check-attempt-002-check-01.error.json")),
    {
      result: "error",
      head: "b".repeat(40),
      attempt: 2,
      check: "check-01",
      reason: "Deterministic check exceeded its 5-minute limit",
      partialOutput: {
        stdout: "captured",
        stderr: "unavailable",
        stdoutTruncated: false,
      },
    }
  );
});

test("aborted checks retain reason and write durable diagnostics with the attempt head", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  useSandbox(runner, {
    exec: async (_command, { onLine }) => {
      onLine("before cancellation");
      controller.abort(expectedReason);
      return new Promise(() => {});
    },
    close: async () => {},
  });
  const controller = new AbortController();
  const expectedReason = new Error("operator cancelled");
  const pending = runner.run("checks", {
    checkAttempt: 3,
    currentHead: "a".repeat(40),
    signal: controller.signal,
  });

  await assert.rejects(pending, (error) => {
    assert.deepEqual(error.diagnostics, [
      "check-attempt-003-check-01.stdout",
      "check-attempt-003-check-01.error.json",
    ]);
    return true;
  });
  assert.equal(
    written.get("check-attempt-003-check-01.stdout"),
    "before cancellation"
  );
  assert.deepEqual(
    JSON.parse(written.get("check-attempt-003-check-01.error.json")),
    {
      result: "error",
      head: "a".repeat(40),
      attempt: 3,
      check: "check-01",
      reason: expectedReason.message,
      partialOutput: {
        stdout: "captured",
        stderr: "unavailable",
        stdoutTruncated: false,
      },
    }
  );
});

test("successful check diagnostics retain complete stdout and stderr", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({
    exitCode: 0,
    stdout: "complete stdout",
    stderr: "complete stderr",
  });
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);

  const result = await runner.run("checks", { checkAttempt: 4 });

  assert.equal(result.result, "passed");
  assert.deepEqual(result.diagnostics, [
    "check-attempt-004-check-01.stdout",
    "check-attempt-004-check-01.stderr",
  ]);
  assert.equal(written.get(result.diagnostics[0]), "complete stdout");
  assert.equal(written.get(result.diagnostics[1]), "complete stderr");
});

test("baseline checks run in a throwaway checks sandbox at the baseline commit, with their own diagnostics", async () => {
  const runner = makeRunner();
  const written = new Map();
  const sandboxes = [];
  const baselineCommit = "9".repeat(40);
  runner.open = async () => {};
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  runner.prepareCheckEnvironment = async (sandbox) => {
    sandboxes.push(["prepare", sandbox.name]);
    return tmpdir();
  };
  runner.execWithDeadline = async (
    _command,
    _milliseconds,
    _signal,
    sandbox
  ) => {
    sandboxes.push(["exec", sandbox.name]);
    return { exitCode: 1, stdout: "out", stderr: "err" };
  };
  runner.taskSandboxes = {
    withBaselineChecks: async (commit, use) => {
      sandboxes.push(["baseline", commit]);
      return use({ name: "baseline" });
    },
  };

  const result = await runner.run("checks", {
    baseline: true,
    head: baselineCommit,
    checkAttempt: 2,
  });

  assert.equal(result.result, "failed");
  assert.match(result.findings[0], /^check-01 exited with code 1/);
  assert.deepEqual(sandboxes, [
    ["baseline", baselineCommit],
    ["prepare", "baseline"],
    ["exec", "baseline"],
  ]);
  assert.deepEqual(result.diagnostics, [
    "check-baseline-attempt-002-check-01.stdout",
    "check-baseline-attempt-002-check-01.stderr",
  ]);
});

async function nativeFixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-native-"));
  const source = join(root, "source");
  const codexHome = join(root, "codex-home");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", source]);
  execFileSync("git", [
    "-C",
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "seed",
  ]);
  const head = execFileSync("git", ["-C", source, "rev-parse", "main"], {
    encoding: "utf8",
  }).trim();
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  return { root, source, codexHome, head };
}

// The fixture worktree hands out sandboxes built by `createSandbox`; Sandcastle's own worktree is not involved.
function nativeRunner(
  fixture,
  createSandbox,
  worktreeOptions = [],
  extra = {}
) {
  return new SandcastlePhaseRunner({
    ...extra,
    task: { ...task, input: { ...task.input, head: fixture.head } },
    repositoryPath: fixture.source,
    branch: "factory/native-test",
    model: "gpt-6-luna",
    codexHome: fixture.codexHome,
    checks: ["true"],
    diagnosticsDirectory: join(fixture.root, "diagnostics"),
    cacheDirectory: join(fixture.root, "cache"),
    runtimeDirectory: join(fixture.root, "runtime"),
    createWorktreeImpl: async (options) => {
      worktreeOptions.push(options);
      return { createSandbox, close: async () => {} };
    },
    resolveGitTool: () =>
      execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
    // seatbelt() refuses to construct off macOS; fixtures record the options instead.
    sandboxProvider: (options) => ({ provider: "fixture-seatbelt", options }),
  });
}

test("fixture: production git resolution still requires Command Line Tools via xcrun", () => {
  let call;
  const stub =
    (path) =>
    (...args) => {
      call = args;
      return `${path}\n`;
    };
  assert.equal(
    resolveCommandLineToolsGit(
      stub("/Library/Developer/CommandLineTools/usr/bin/git")
    ),
    "/Library/Developer/CommandLineTools/usr/bin/git"
  );
  assert.deepEqual(call.slice(0, 2), ["/usr/bin/xcrun", ["--find", "git"]]);
  assert.throws(
    () =>
      resolveCommandLineToolsGit(stub("/Applications/Xcode.app/usr/bin/git")),
    /xcrun did not resolve Git inside Command Line Tools/
  );
});

test("fixture: injected resolver means open() never invokes xcrun", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, async () => {
      throw new Error("stop");
    });
    await assert.rejects(runner.open(), /stop/);
    assert.ok(!runner.gitToolPath.includes("xcrun"));
    assert.notEqual(runner.resolveGitTool, resolveCommandLineToolsGit);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("native execution retains temporary directories and permits repeated successful close", async () => {
  const fixture = await nativeFixture();
  let agentTemp;
  const sandbox = setupSandbox(fixture);
  const exec = sandbox.exec;
  sandbox.exec = async (command) =>
    command.includes("heredoc-probe")
      ? { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" }
      : exec(command);
  sandbox.run = async ({ agent }) => {
    agentTemp = agent.env.TMPDIR;
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  };
  const runner = nativeRunner(fixture, async () => sandbox, [], {
    requiresTerminationConfirmation: () => true,
  });
  try {
    await runner.run("implementation", {
      currentHead: fixture.head,
      phaseAttempt: 1,
    });
    await runner.run("checks", { currentHead: fixture.head });
    const checkCommand = sandbox.commands.find((command) =>
      /TMPDIR=.* true$/.test(command)
    );
    const checkTemp = checkCommand.match(/^TMPDIR='([^']+)'/)[1];
    await runner.close();
    await runner.close();
    assert.ok((await stat(agentTemp)).isDirectory());
    assert.ok((await stat(checkTemp)).isDirectory());
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture execution removes check temporary directories and closes", async () => {
  const fixture = await nativeFixture();
  const sandbox = setupSandbox(fixture);
  const runner = nativeRunner(fixture, async () => sandbox);
  try {
    await mkdir(join(fixture.root, "runtime", "tmp"), { recursive: true });
    await runner.run("checks", { currentHead: fixture.head });
    const command = sandbox.commands.find((value) =>
      /TMPDIR=.* true$/.test(value)
    );
    const directory = command.match(/^TMPDIR='([^']+)'/)[1];
    await assert.rejects(stat(directory), { code: "ENOENT" });
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: implementation opens Sandcastle's native named-branch worktree in the source checkout without an external clone", async () => {
  const fixture = await nativeFixture();
  try {
    let received;
    const worktrees = [];
    const sandbox = {
      async exec(command) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        if (command.startsWith("git status"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
      async close() {},
    };
    const runner = nativeRunner(
      fixture,
      async (options) => {
        received = options;
        return sandbox;
      },
      worktrees
    );
    await runner.open();
    assert.deepEqual(worktrees, [
      {
        cwd: fixture.source,
        branchStrategy: {
          type: "branch",
          branch: "factory/native-test",
          baseBranch: fixture.head,
        },
      },
    ]);
    assert.equal(received.sandbox.provider, "fixture-seatbelt");
    assert.equal(
      received.sandbox.options.env.UV_CACHE_DIR,
      join(fixture.root, "cache")
    );
    await assert.rejects(stat(join(fixture.root, "runtime", "repository")), {
      code: "ENOENT",
    });
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: native worktree setup failure is reported as observed, with no clone fallback", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, async () => {
      throw new Error("Seatbelt denied worktree");
    });
    await assert.rejects(runner.open(), /Seatbelt denied worktree/);
    await assert.rejects(stat(join(fixture.root, "runtime", "repository")), {
      code: "ENOENT",
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// A model sandbox whose exec answers the runner's own git/env probes and records everything else.
function setupSandbox(fixture, { setupResult = {} } = {}) {
  const commands = [];
  return {
    commands,
    async exec(command) {
      if (command === "git rev-parse HEAD")
        return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
      if (command.startsWith("git status"))
        return { exitCode: 0, stdout: "", stderr: "" };
      if (command.startsWith("node -e"))
        return { exitCode: 0, stdout: "[]", stderr: "" };
      commands.push(command);
      return { exitCode: 0, stdout: "", stderr: "", ...setupResult };
    },
    async close() {},
  };
}

test("fixture: the setup commands run in the model sandbox before the model preflights, one at a time in file order", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture);
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["npm ci", "npm run build"],
    });
    await runner.open();
    assert.deepEqual(sandbox.commands, ["npm ci", "npm run build"]);
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup command leaves no open sandbox", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture, { setupResult: { exitCode: 9 } });
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["npm ci"],
    });
    await assert.rejects(runner.run("implementation", {}), (error) => {
      assert.equal(error.setupFailure.command, "npm ci");
      assert.equal(error.setupFailure.exitCode, 9);
      return true;
    });
    assert.equal(runner.sandbox, undefined);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: setup that leaves tracked or unignored files fails with a message about ignoring its output", async () => {
  const fixture = await nativeFixture();
  try {
    const sandbox = setupSandbox(fixture);
    const exec = sandbox.exec;
    sandbox.exec = async (command) =>
      command.startsWith("git status")
        ? { exitCode: 0, stdout: "?? setup.marker\n", stderr: "" }
        : exec(command);
    const runner = nativeRunner(fixture, async () => sandbox, [], {
      setup: ["touch setup.marker"],
    });
    await assert.rejects(
      runner.open(),
      /Setup left uncommitted changes[\s\S]*gitignore[\s\S]*\?\? setup\.marker/
    );
    assert.equal(runner.sandbox, undefined);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: the sandbox env keeps the uv cache and the runtime mount but sets no Python project environment", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  assert.equal(options.env.UV_CACHE_DIR, "/task/cache");
  assert.deepEqual(Object.keys(options.env).sort(), [
    "CODEX_HOME",
    "UV_CACHE_DIR",
  ]);
  assert.ok(
    options.mounts.some(
      (mount) => mount.hostPath === "/task/runtime" && !mount.readonly
    )
  );
  assert.ok(
    !options.mounts.some((mount) => mount.hostPath === "/tmp"),
    "the model sandbox has no host /tmp"
  );
});

test("fixture: preparing the check environment on a Node-only worktree runs no python and returns the private temp root", async () => {
  const fixture = await nativeFixture();
  try {
    const runner = nativeRunner(fixture, async () => ({}));
    await mkdir(join(fixture.root, "runtime"));
    const commands = [];
    const sandbox = {
      async exec(command) {
        commands.push(command);
        const result = spawnSync("sh", ["-c", command], {
          cwd: fixture.source,
          encoding: "utf8",
        });
        return {
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    };
    const tempRoot = await runner.prepareCheckEnvironment(sandbox);
    assert.equal(tempRoot, join(fixture.root, "runtime", "tmp"));
    assert.equal((await stat(tempRoot)).mode & 0o777, 0o700);
    assert.ok(
      commands.every((command) => !/python|venv/.test(command)),
      commands.join("\n")
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: model-phase sandbox options contain no host /tmp mount; only the checks sandbox mounts it", async () => {
  const fixture = await nativeFixture();
  try {
    const created = [];
    const sandbox = {
      async exec(command) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        if (command.startsWith("touch "))
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Operation not permitted",
          };
        return {
          exitCode: 0,
          stdout: command.startsWith("git") ? "" : "[]",
          stderr: "",
        };
      },
      async close() {},
    };
    const runner = nativeRunner(fixture, async (options) => {
      created.push(options.sandbox.options);
      return sandbox;
    });
    await runner.open();
    const [modelOptions] = created;
    const tmpMounts = (options) =>
      options.mounts.filter((mount) => mount.hostPath === "/tmp");
    assert.deepEqual(tmpMounts(modelOptions), []);

    await runner.taskSandboxes.withChecks(async () => {});
    const checksOptions = created[1];
    assert.deepEqual(tmpMounts(checksOptions), [
      { hostPath: "/tmp", sandboxPath: "/tmp" },
    ]);
    // The two sandboxes differ only by that mount.
    assert.deepEqual(
      checksOptions.mounts.filter((mount) => mount.hostPath !== "/tmp"),
      modelOptions.mounts
    );
    assert.deepEqual(checksOptions.env, modelOptions.env);
    // Automatic gc is off in both sandboxes (git env config), merged with the existing env.
    for (const options of [modelOptions, checksOptions]) {
      assert.equal(options.env.GIT_CONFIG_KEY_0, "gc.auto");
      assert.equal(options.env.GIT_CONFIG_VALUE_0, "0");
      assert.ok(options.env.CODEX_HOME);
    }
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("fixture: the host xcrun cache file is mounted read-only so the /usr/bin/git shim stays silent for children with a scrubbed PATH", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
    xcrunCachePath: "/var/folders/ab/T/xcrun_db",
  });
  assert.deepEqual(
    options.mounts.filter((mount) => mount.hostPath.endsWith("xcrun_db")),
    [
      {
        hostPath: "/var/folders/ab/T/xcrun_db",
        sandboxPath: "/var/folders/ab/T/xcrun_db",
        readonly: true,
      },
    ]
  );
  const without = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  assert.ok(
    !without.mounts.some((mount) => mount.hostPath.endsWith("xcrun_db"))
  );
});

test("fixture: uv workspace metadata above the managed worktree is mounted read-only, not the whole checkout", () => {
  const options = nativeSandboxOptions({
    codexHome: "/task/codex-home",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
    workspaceMetadataPaths: ["/app/pyproject.toml"],
  });
  assert.deepEqual(
    options.mounts.filter((mount) => mount.hostPath === "/app/pyproject.toml"),
    [
      {
        hostPath: "/app/pyproject.toml",
        sandboxPath: "/app/pyproject.toml",
        readonly: true,
      },
    ]
  );
  assert.ok(!options.mounts.some((mount) => mount.hostPath === "/app"));
});

async function agentPhaseHarness(runResult, extra = {}) {
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "factory-evidence-test-")
  );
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
    ["-C", repositoryPath, "rev-parse", "HEAD"],
    { encoding: "utf8" }
  ).trim();
  const runtimeDirectory = await mkdtemp(
    join(tmpdir(), "factory-runtime-test-")
  );
  const runner = new SandcastlePhaseRunner({
    task: { ...task, input: { head } },
    repositoryPath,
    branch: "factory/evidence-test",
    model: "gpt-6-luna",
    codexHome: "/task/codex-home",
    checks: ["npm test"],
    diagnosticsDirectory: join(runtimeDirectory, "diagnostics"),
    cacheDirectory: "/task/cache",
    runtimeDirectory,
    ...extra,
  });
  runner.gitToolPath = "git";
  runner.open = async () => {};
  runner.readHead = async () => head;
  runner.readWorkingTreeStatus = async () => "";
  runner.writeDiagnostic = async () => {};
  const execCommands = [];
  const state = {
    probeResult: () => ({
      exitCode: 0,
      stdout: "factory-heredoc-probe\n",
      stderr: "",
    }),
  };
  runner.sandbox = {
    run: runResult,
    exec: async (command) => {
      execCommands.push(command);
      return state.probeResult(command);
    },
  };
  const evidence = [];
  const context = {
    currentHead: head,
    phaseAttempt: 1,
    captureEvidence: async (item) => evidence.push(item),
  };
  return {
    runner,
    context,
    evidence,
    execCommands,
    state,
    runtimeDirectory,
    cleanup: async () => {
      await rm(repositoryPath, { recursive: true, force: true });
      await rm(runtimeDirectory, { recursive: true, force: true });
    },
  };
}

test("Claude Explore uses invocation-local subscription auth without Codex mounts", async () => {
  const fixture = await nativeFixture();
  const tokenFile = join(fixture.root, "subscription-token");
  await writeFile(tokenFile, "fake-subscription-canary", { mode: 0o600 });
  const harness = await agentPhaseHarness(
    async (options) => {
      assert.equal(
        options.agent.env.CLAUDE_CODE_OAUTH_TOKEN,
        "fake-subscription-canary"
      );
      assert.equal(
        options.agent.env.CLAUDE_CODE_TMPDIR,
        options.agent.env.TMPDIR
      );
      assert.equal(
        options.agent.env.CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB,
        "0"
      );
      assert.equal(options.agent.name, "claude-code");
      return {
        stdout: `<factory-result>${JSON.stringify({ result: "complete", summary: "done", ...Object.fromEntries(["question", "reproduction", "findings", "competingExplanations", "solutions", "nextAction", "limitations", "conclusion", "baseline", "missingEvidence"].map((key) => [key, "fixture"])), experiments: [] })}</factory-result>`,
        commits: [],
      };
    },
    {
      modelSelection: { provider: "claude", model: "sonnet" },
      codexHome: undefined,
      claudeTokenFile: tokenFile,
      exploration: true,
      checks: [],
    }
  );
  try {
    const result = await harness.runner.run("exploration", harness.context);
    assert.equal(result.summary, "done");
    const options = nativeSandboxOptions({
      cacheDirectory: "/cache",
      runtimeDirectory: "/runtime",
    });
    assert.equal(Object.hasOwn(options.env, "CODEX_HOME"), false);
    assert.equal(
      options.mounts.some(
        (mount) => !mount.hostPath || mount.hostPath === "/tmp"
      ),
      false
    );
  } finally {
    await harness.cleanup();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("model failure retains bounded stderr and error-event output as diagnostics and error text", async () => {
  const usage = "You have reached your usage limit";
  const harness = await agentPhaseHarness(async (options) => {
    options.logging.onAgentStreamEvent({
      type: "raw",
      line: JSON.stringify({
        type: "error",
        error: { data: { message: usage } },
      }),
    });
    throw new Error("codex exited with code 1:\nReading prompt from stdin...");
  });
  const diagnostics = [];
  harness.runner.writeDiagnostic = async (name, contents) =>
    diagnostics.push({ name, contents });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /Reading prompt from stdin/);
        assert.match(error.message, new RegExp(usage));
        return true;
      }
    );
    const modelError = diagnostics.find(({ name }) =>
      name.endsWith("-model-error.txt")
    );
    assert.ok(modelError);
    assert.match(modelError.contents, /Reading prompt from stdin/u);
    assert.match(modelError.contents, new RegExp(usage));
  } finally {
    await harness.cleanup();
  }
});

test("model failure output keeps a bounded tail and the end of long stream errors", async () => {
  const ending = "usage limit reached at the end";
  const longMessage = `${"x".repeat(5000)}${ending}`;
  const harness = await agentPhaseHarness(async (options) => {
    options.logging.onAgentStreamEvent({
      type: "raw",
      line: JSON.stringify({ type: "turn.failed", message: longMessage }),
    });
    throw new Error("codex exited with code 1:\nReading prompt from stdin...");
  });
  const diagnostics = [];
  harness.runner.writeDiagnostic = async (name, contents) =>
    diagnostics.push({ name, contents });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error.message.length <= 4000);
        assert.ok(error.message.includes(ending));
        return true;
      }
    );
    const modelError = diagnostics.find(({ name }) =>
      name.endsWith("-model-error.txt")
    );
    assert.ok(modelError);
    const stream = modelError.contents.split("stdout stream:\n")[1];
    assert.ok(stream.length <= 4000);
    assert.ok(stream.includes(ending));
  } finally {
    await harness.cleanup();
  }
});

for (const phase of ["implementation", "review", "correction"])
  test(`Claude ${phase} native auth/quota/model/transport failures never forward native error text`, async () => {
    const fixture = await nativeFixture();
    const tokenFile = join(fixture.root, "token");
    await writeFile(tokenFile, "fake-error-canary", { mode: 0o600 });
    const harness = await agentPhaseHarness(
      async () => {
        throw new Error(
          "invalid auth fake-error-canary reset at invented time"
        );
      },
      {
        modelSelection: { provider: "claude", model: "sonnet" },
        codexHome: undefined,
        claudeTokenFile: tokenFile,
      }
    );
    try {
      await assert.rejects(
        harness.runner.run(phase, harness.context),
        (error) => {
          assert.doesNotMatch(error.message, /fake-error-canary|reset at/);
          assert.match(error.message, /Claude invocation failed/);
          return true;
        }
      );
    } finally {
      await harness.cleanup();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

test("Claude refuses ambient and dotenv subscription/auth routes before opening a sandbox", async () => {
  const f = await nativeFixture();
  const runner = () =>
    nativeRunner(
      f,
      () => assert.fail("must refuse before sandbox creation"),
      [],
      { modelSelection: { provider: "claude", model: "sonnet" } }
    );
  const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "fake-ambient-canary";
    await assert.rejects(
      runner().open(undefined, f.head),
      /Remove ambient provider/
    );
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    await mkdir(join(f.source, ".sandcastle"));
    for (const key of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_USE_VERTEX",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_BASE_URL",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(f.source, ".sandcastle", ".env"),
        `${key}=fake-canary\n`
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        runner().open(undefined, f.head),
        /Remove provider credentials\/overrides/
      );
    }
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Claude refuses missing, shared, symlinked and repository token input before setup", async () => {
  const f = await nativeFixture();
  try {
    const file = join(f.root, "token");
    const run = (claudeTokenFile) =>
      nativeRunner(
        f,
        () => assert.fail("private auth input must be validated before setup"),
        [],
        {
          modelSelection: { provider: "claude", model: "sonnet" },
          claudeTokenFile,
        }
      ).run("implementation", { currentHead: f.head });
    await assert.rejects(run(undefined), /--claude-token-file/);
    await assert.rejects(run(f.root), /owner-only/);
    await writeFile(file, "fake-canary", { mode: 0o644 });
    await chmod(file, 0o644);
    await assert.rejects(run(file), /owner-only/);
    await chmod(file, 0o600);
    const link = join(f.root, "token-link");
    await symlink(file, link);
    await assert.rejects(run(link), /symlinks are refused/);
    await chmod(f.source, 0o700);
    const inRepo = join(f.source, "token");
    await writeFile(inRepo, "fake-canary", { mode: 0o600 });
    await assert.rejects(run(inRepo), /outside repositories/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Codex preserves its sandbox preflight without requiring unrelated host provider exports to be removed", async () => {
  const f = await nativeFixture();
  const previous = process.env.ANTHROPIC_API_KEY;
  const runner = nativeRunner(f, async () => setupSandbox(f));
  try {
    process.env.ANTHROPIC_API_KEY = "fake-unrelated-host-canary";
    await runner.open(undefined, f.head);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
    await runner.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("model invocation refuses a phase selection different from its requested identity", async () => {
  let invoked = false;
  const { runner, context, cleanup } = await agentPhaseHarness(async () => {
    invoked = true;
  });
  try {
    await assert.rejects(
      runner.run("implementation", {
        ...context,
        modelSelection: { provider: "codex", model: "replacement" },
      }),
      /selection.*match/i
    );
    assert.equal(invoked, false);
  } finally {
    await cleanup();
  }
});

test("a completed attempt retains prompt evidence labeled with the form that exists", async () => {
  const { runner, context, evidence, cleanup } = await agentPhaseHarness(
    async () => ({
      stdout:
        '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
      commits: [],
      iterations: [{}],
    })
  );
  try {
    await runner.run("implementation", context);
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.equal(prompt.form, "template-and-arguments");
    assert.match(prompt.template, /\{\{request\}\}/);
    assert.equal(prompt.arguments.request, task.request);
    assert.match(prompt.nativeUnavailableReason, /session id/);
  } finally {
    await cleanup();
  }
});

test("a completed attempt references the native session record when it holds the task request", async () => {
  const sessionDirectory = await mkdtemp(
    join(tmpdir(), "factory-native-session-")
  );
  const sessionPath = join(sessionDirectory, "rollout-1-sess-9.jsonl");
  const { runner, context, evidence, cleanup } = await agentPhaseHarness(
    async ({ promptArgs }) => {
      await writeFile(
        sessionPath,
        `${JSON.stringify({ payload: { type: "message", role: "user", content: [{ type: "input_text", text: promptArgs.request }] } })}\n`
      );
      return {
        stdout:
          '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
        commits: [],
        iterations: [{ sessionId: "sess-9" }],
      };
    }
  );
  runner.findCodexSession = async (id) => ({
    path: id === "sess-9" ? sessionPath : undefined,
  });
  try {
    await runner.run("implementation", context);
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.deepEqual(prompt, {
      form: "native-session",
      sessionId: "sess-9",
      sessionPath,
      userInputIncludesRequest: true,
    });
  } finally {
    await cleanup();
    await rm(sessionDirectory, { recursive: true, force: true });
  }
});

test("resolved identity is attributable optional metadata and never changes a successful verdict", async (t) => {
  for (const [name, records, expected] of [
    [
      "known",
      [{ type: "turn_context", payload: { model: "backend-2026" } }],
      "backend-2026",
    ],
    ["missing", [{ type: "usage", model: "advertised" }], null],
    [
      "conflicting",
      [
        { type: "turn_context", payload: { model: "one" } },
        { type: "turn_context", payload: { model: "two" } },
      ],
      null,
    ],
    ["malformed", [{ type: "turn_context", payload: { model: 4 } }], null],
    ["extractor failure", null, null],
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(name, async () => {
      const { runner, context, evidence, runtimeDirectory, cleanup } =
        await agentPhaseHarness(async () => ({
          stdout:
            '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
          commits: [],
          iterations: [{ sessionId: "sess-identity" }],
        }));
      const sessionPath = join(runtimeDirectory, "session.jsonl");
      runner.findCodexSession = async () => ({ path: sessionPath });
      if (records)
        await writeFile(
          sessionPath,
          [
            {
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: task.request }],
              },
            },
            ...records,
          ]
            .map(JSON.stringify)
            .join("\n")
        );
      try {
        assert.equal(
          (await runner.run("implementation", context)).result,
          "question"
        );
        const item = evidence.find(
          (candidateItem) => candidateItem.returnedState === "available"
        );
        assert.deepEqual(item.modelSelection, {
          provider: "codex",
          model: "gpt-6-luna",
        });
        assert.equal(item.resolvedModel.model, expected);
        assert.equal(item.resolvedModel.status, expected ? "known" : "unknown");
        if (expected)
          assert.equal(item.resolvedModel.provenance.sessionPath, sessionPath);
      } finally {
        await cleanup();
      }
    });
});

test("an abrupt model failure reports prompt evidence as unavailable", async () => {
  const { runner, context, evidence, cleanup } = await agentPhaseHarness(
    async () => {
      throw new Error("model crashed");
    }
  );
  try {
    await assert.rejects(
      runner.run("implementation", context),
      /model crashed/
    );
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.equal(prompt.form, "unavailable");
    assert.equal(prompt.template, undefined);
  } finally {
    await cleanup();
  }
});

test("Claude metadata stays unknown for missing, ambiguous or malformed native identity without repairing valid output", async (t) => {
  for (const models of [[], ["one", "two"], [7]])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(JSON.stringify(models), async () => {
      const f = await nativeFixture();
      const tokenFile = join(f.root, "token");
      await writeFile(tokenFile, "fake-canary", { mode: 0o600 });
      let calls = 0;
      const harness = await agentPhaseHarness(
        async () => {
          calls++;
          return {
            stdout:
              '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
            commits: [],
            iterations: [{ sessionId: "metadata" }],
            resume: () => assert.fail("metadata must never cause repair"),
          };
        },
        {
          modelSelection: { provider: "claude", model: "sonnet" },
          claudeTokenFile: tokenFile,
          codexHome: undefined,
        }
      );
      try {
        const directory = harness.runner.claudeSessionStorage.hostProjectsDir;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
          join(directory, "metadata.jsonl"),
          [
            { type: "user", message: { role: "user", content: task.request } },
            ...models.map((model) => ({
              type: "assistant",
              message: { model },
            })),
          ]
            .map(JSON.stringify)
            .join("\n")
        );
        assert.equal(
          (await harness.runner.run("implementation", harness.context)).result,
          "question"
        );
        assert.equal(calls, 1);
        assert.equal(harness.evidence[0].resolvedModel.status, "unknown");
        assert.deepEqual(harness.evidence[0].modelSelection, {
          provider: "claude",
          model: "sonnet",
        });
      } finally {
        await harness.cleanup();
        await rm(f.root, { recursive: true, force: true });
      }
    });
});

test("implementation passes summary, choices and blocker through, and a question may follow edits", async () => {
  const edited = "9".repeat(40);
  const narrative = {
    summary: "Did it",
    choices: ["chose A"],
    blocker: "needs B",
  };
  const reply = (result) => async () => ({
    stdout: `<factory-result>${JSON.stringify(result)}</factory-result>`,
    commits: [{ sha: edited }],
    iterations: [{}],
  });

  let harness = await agentPhaseHarness(
    reply({ result: "implemented", ...narrative })
  );
  try {
    const original = harness.runner.readHead;
    let reads = 0;
    harness.runner.readHead = async () => (reads++ === 0 ? original() : edited);
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      { result: "implemented", head: edited, ...narrative }
    );
  } finally {
    await harness.cleanup();
  }

  harness = await agentPhaseHarness(
    reply({ result: "question", questions: ["which?"], ...narrative })
  );
  try {
    const original = harness.runner.readHead;
    let reads = 0;
    harness.runner.readHead = async () => (reads++ === 0 ? original() : edited);
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      {
        result: "question",
        questions: ["which?"],
        head: edited,
        ...narrative,
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a question after uncommitted edits is a blocked result carrying a diff summary, not an error", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout:
      '<factory-result>{"result":"question","questions":["Which tree?"],"blocker":"Unsure","summary":"Partial"}</factory-result>',
    commits: [],
    iterations: [{}],
  }));
  const baseProbe = harness.state.probeResult;
  harness.state.probeResult = (command) =>
    command === "git diff --stat HEAD"
      ? {
          exitCode: 0,
          stdout:
            " lib/a.py | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n",
          stderr: "",
        }
      : baseProbe(command);
  try {
    let calls = 0;
    harness.runner.readWorkingTreeStatus = async () =>
      calls++ === 0 ? "" : " M lib/a.py\n?? lib/new.py";
    const result = await harness.runner.run("implementation", harness.context);
    assert.equal(result.result, "question");
    assert.deepEqual(result.questions, ["Which tree?"]);
    assert.equal(result.blocker, "Unsure");
    assert.match(result.diffSummary, /lib\/a\.py \| 4/);
    assert.match(result.diffSummary, /\?\? lib\/new\.py/);
  } finally {
    await harness.cleanup();
  }
});

test("the implementation agent gets task-owned, owner-only temporary settings removed after the phase", async () => {
  let seen;
  let agentEnv;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    agentEnv = agent.env;
    seen = await stat(agentEnv.TMPDIR);
    seen = { mode: seen.mode & 0o777, isDirectory: seen.isDirectory() };
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.ok(
      agentEnv.TMPDIR.startsWith(join(harness.runtimeDirectory, "tmp")),
      agentEnv.TMPDIR
    );
    assert.equal(agentEnv.TMPPREFIX, join(agentEnv.TMPDIR, "zsh-"));
    assert.deepEqual(seen, { mode: 0o700, isDirectory: true });
    await assert.rejects(stat(agentEnv.TMPDIR), { code: "ENOENT" });
  } finally {
    await harness.cleanup();
  }
});

test("a preflight probe runs git status and a zsh heredoc with task temporary settings before the model", async () => {
  let tmpdirAtModel;
  const harness = await agentPhaseHarness(async ({ agent }) => {
    tmpdirAtModel = agent.env.TMPDIR;
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.equal(harness.execCommands.length, 2);
    assert.match(
      harness.execCommands[0],
      /^TMPDIR='[^']+' TMPPREFIX='[^']+' git status/
    );
    assert.match(
      harness.execCommands[1],
      /^TMPDIR='[^']+' TMPPREFIX='[^']+' zsh -c /
    );
    assert.match(harness.execCommands[1], /cat > .*heredoc-probe.* <</);
    assert.match(harness.execCommands[1], /cat .*heredoc-probe.* && rm /);
    assert.ok(
      harness.execCommands.every((command) => command.includes(tmpdirAtModel))
    );
  } finally {
    await harness.cleanup();
  }
});

test("a failing probe stops the run before the model with an error naming the probe and TMPDIR", async () => {
  let modelCalls = 0;
  const harness = await agentPhaseHarness(async () => {
    modelCalls += 1;
    return { stdout: "", commits: [], iterations: [{}] };
  });
  harness.state.probeResult = (command) =>
    command.includes("git status")
      ? {
          exitCode: 1,
          stdout: "",
          stderr:
            "git: error: couldn't create cache file (errno=Operation not permitted)",
        }
      : { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /preflight probe "git status" failed/);
        assert.match(
          error.message,
          new RegExp(`TMPDIR=${harness.runtimeDirectory}`)
        );
        assert.match(error.message, /TMPPREFIX=/);
        assert.match(error.message, /Operation not permitted/);
        return true;
      }
    );
    assert.equal(modelCalls, 0);

    harness.state.probeResult = (command) =>
      command.includes("git status")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : {
            exitCode: 1,
            stdout: "",
            stderr:
              "zsh:1: can't create temp file for here document: operation not permitted",
          };
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      /preflight probe "zsh heredoc" failed/
    );
    assert.equal(modelCalls, 0);

    harness.state.probeResult = (command) =>
      command.includes("git status")
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 0, stdout: "wrong content\n", stderr: "" };
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      /preflight probe "zsh heredoc" failed/
    );
    assert.equal(modelCalls, 0);
  } finally {
    await harness.cleanup();
  }
});

test("the runner announces readiness for the first turn after the probe and before the model", async () => {
  const order = [];
  const harness = await agentPhaseHarness(async () => {
    order.push("model");
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  const probe = harness.state.probeResult;
  harness.state.probeResult = (command) => {
    order.push("probe");
    return probe(command);
  };
  try {
    assert.equal(harness.runner.reportsReadiness, true);
    await harness.runner.run("implementation", {
      ...harness.context,
      readyForFirstTurn: async () => order.push("ready"),
    });
    assert.deepEqual(order, ["probe", "probe", "ready", "model"]);
  } finally {
    await harness.cleanup();
  }
});

test("a failing probe never announces readiness", async () => {
  let announced = 0;
  const harness = await agentPhaseHarness(async () => {
    throw new Error("the model must not run");
  });
  harness.state.probeResult = () => ({
    exitCode: 1,
    stdout: "",
    stderr: "denied",
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", {
        ...harness.context,
        readyForFirstTurn: async () => (announced += 1),
      }),
      /preflight probe/
    );
    assert.equal(announced, 0);
  } finally {
    await harness.cleanup();
  }
});

test("an API-key preflight rejection never announces readiness", async () => {
  let announced = 0;
  const harness = await agentPhaseHarness(async () => {
    throw new Error("the model must not run");
  });
  harness.runner.open = async () => {
    throw new Error(
      "Sandbox environment contains disallowed provider configuration"
    );
  };
  try {
    await assert.rejects(
      harness.runner.run("implementation", {
        ...harness.context,
        readyForFirstTurn: async () => (announced += 1),
      }),
      /disallowed provider configuration/
    );
    assert.equal(announced, 0);
  } finally {
    await harness.cleanup();
  }
});

test("fixture: both sandboxes mount the source HEAD, packed-refs and description read-only", async () => {
  const fixture = await nativeFixture();
  try {
    execFileSync("git", ["-C", fixture.source, "pack-refs", "--all"]);
    const created = [];
    const sandbox = {
      async exec(command) {
        if (command === "git rev-parse HEAD")
          return { exitCode: 0, stdout: `${fixture.head}\n`, stderr: "" };
        return {
          exitCode: 0,
          stdout: command.startsWith("git") ? "" : "[]",
          stderr: "",
        };
      },
      async close() {},
    };
    const runner = nativeRunner(fixture, async (options) => {
      created.push(options.sandbox.options);
      return sandbox;
    });
    await runner.open();
    await runner.taskSandboxes.withChecks(async () => {});
    const gitDir = join(await realpath(fixture.source), ".git");
    assert.equal(created.length, 2);
    for (const options of created) {
      assert.deepEqual(
        options.mounts.filter((mount) => mount.hostPath.startsWith(gitDir)),
        ["HEAD", "packed-refs", "description"].map((name) => ({
          hostPath: join(gitDir, name),
          sandboxPath: join(gitDir, name),
          readonly: true,
        }))
      );
    }
    await runner.close();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("the checks phase is guarded: a check that moves a source branch fails the run with the diff", async () => {
  const harness = await agentPhaseHarness(async () => ({}));
  try {
    const source = harness.runner.sourceRepositoryPath;
    const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    harness.runner.prepareCheckEnvironment = async () => tmpdir();
    stubChecksSandbox(harness.runner);
    harness.runner.execWithDeadline = async () => {
      execFileSync("git", ["-C", source, "tag", "planted"]);
      execFileSync("git", [
        "-C",
        source,
        "update-ref",
        "refs/remotes/origin/main",
        head,
      ]);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };
    const notes = [];
    await assert.rejects(
      harness.runner.run("checks", {
        checkAttempt: 1,
        recordSourceGitNotes: async (lines) => notes.push(...lines),
      }),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        /^refs\/tags\/planted: created at /.test(error.sourceGitChanges[0])
    );
    assert.deepEqual(notes, [`refs/remotes/origin/main: created at ${head}`]);
  } finally {
    await harness.cleanup();
  }
});

test("a model phase cannot delete a retained coordinator baseline ref", async () => {
  const baselineRef = "refs/heads/factory/native-test-baseline";
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "update-ref",
      "-d",
      baselineRef,
    ]);
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "update-ref",
      baselineRef,
      "HEAD",
    ]);
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges?.some((line) =>
          line.startsWith(`${baselineRef}: deleted`)
        )
    );
  } finally {
    await harness.cleanup();
  }
});

test("a model phase that changes the source repository's refs fails with the diff and no restore", async () => {
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        /^refs\/tags\/planted: created at [0-9a-f]{40}$/.test(
          error.sourceGitChanges[0]
        )
    );
    // Reported, not restored.
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "rev-parse",
      "refs/tags/planted",
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a guard failure after the model committed keeps the model's summary and the task branch head on the error", async () => {
  const committed = "9".repeat(40);
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    harness.modelHasRun = true;
    return {
      stdout:
        '<factory-result>{"result":"implemented","summary":"Added the loader.","choices":["YAML"]}</factory-result>',
      commits: [{ sha: committed }],
      iterations: [{}],
    };
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () =>
    harness.modelHasRun ? committed : startHead;
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        error.modelWork.head === committed &&
        error.modelWork.summary === "Added the loader." &&
        error.modelWork.choices[0] === "YAML"
    );
  } finally {
    await harness.cleanup();
  }
});

test("a guard failure with an unreadable model result and an unmoved head records no model work", async () => {
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    return { stdout: "no result tag", commits: [], iterations: [{}] };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 && error.modelWork === undefined
    );
  } finally {
    await harness.cleanup();
  }
});

// A phase that fails after the model ran must keep what the model left on the task branch, whatever the failure.
// Stands in for a model that committed `committed`: the head reads as moved once the model has run.
async function committedModelHarness(runResult) {
  const committed = "9".repeat(40);
  const harness = await agentPhaseHarness(async (options) => {
    harness.modelHasRun = true;
    return runResult(options, committed);
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () =>
    harness.modelHasRun ? committed : startHead;
  // The engine's reference names the file by an absolute path; the relative path belongs to the state.
  const evidencePath =
    "/state/evidence/check-retention-test/implementation-attempt-001-x.json";
  harness.context.captureEvidence = async (item) => {
    harness.evidence.push(item);
    return {
      path: "evidence/check-retention-test/implementation-attempt-001-x.json",
      absolutePath: evidencePath,
    };
  };
  return Object.assign(harness, { committed, evidencePath });
}

test("a result still invalid after the resume rejects with the typed error carrying git's head, the raw blocks, both errors and both evidence paths", async () => {
  const [turn1, resumed] = await Promise.all([
    fixture("issue-37-review-turn1.txt"),
    fixture("issue-37-review-resumed.txt"),
  ]);
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: committingTurn(resumed),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.phase, "implementation");
        assert.equal(error.kind, "invalid");
        assert.match(
          error.resultError,
          /^Unexpected non-whitespace character after JSON at position 3015/
        );
        assert.deepEqual(
          error.blocks,
          [
            ...resumed.matchAll(
              /<factory-result>([\s\S]*?)<\/factory-result>/gu
            ),
          ].map((match) => match[1])
        );
        assert.equal(error.turns.length, 2);
        assert.match(error.turns[0].error, /position 3308/);
        assert.match(error.turns[1].error, /position 3015/);
        assert.equal(error.turns[0].blocks[0].includes("</summary>"), true);
        assert.deepEqual(
          error.turns.map((turn) => turn.evidence.absolutePath),
          [
            "/state/evidence/check-retention-test/implementation-attempt-001-1.json",
            "/state/evidence/check-retention-test/implementation-attempt-001-2.json",
          ]
        );
        // Head and commits come from git and the recorded commits, never from the damaged text.
        assert.equal(error.head, harness.committed);
        assert.deepEqual(error.commits, [{ sha: harness.committed }]);
        assert.deepEqual(error.modelWork, { head: harness.committed });
        // The message still names both evidence files, so a phase the engine does not map reads as before.
        assert.match(error.message, /did not contain valid JSON/);
        assert.match(error.message, /implementation-attempt-001-1\.json/);
        assert.match(error.message, /implementation-attempt-001-2\.json/);
        return true;
      }
    );
    assert.equal(resumePrompts(harness).length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("a result still invalid after the resume with no commit carries no head, and keeps the raw blocks", async () => {
  const turn1 = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: () => ({
      stdout:
        '<factory-result>{"result":"question","questions":["Which behavior?"]}}</factory-result>',
    }),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.head, undefined);
        assert.deepEqual(error.commits, []);
        assert.equal(error.modelWork, undefined);
        assert.deepEqual(error.blocks, [
          '{"result":"question","questions":["Which behavior?"]}}',
        ]);
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a missing block after the resume still rejects as a plain failure, even when the first turn was invalid", async () => {
  const turn1 = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: () => ({ stdout: "gave up" }),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.equal(error instanceof InvalidResultError, false);
        assert.match(error.message, /contained no <factory-result> block/);
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a result block that is absent names the raw-output evidence too, and keeps the model's commit", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout: "no result block",
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /contained no <factory-result> block/);
        assert.ok(error.message.includes(harness.evidencePath));
        assert.equal(error.modelWork.head, harness.committed);
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

// Runs a model phase whose first turn is `first()` and whose resumed turn, if one is asked for, is `resumed()`.
// Each returns the turn's stdout and commits; `moveHead` makes the task branch head the model's commit.
async function continuationHarness({ first, resumed }) {
  const committed = "9".repeat(40);
  const calls = [];
  let moved = false;
  let numbered = 0;
  const turn = (partial) => ({
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    ...partial,
  });
  const harness = await agentPhaseHarness(async (options) => {
    calls.push({ kind: "run", options });
    const tempDirectory = options.agent.env.TMPDIR;
    calls.at(-1).tempDirectoryExists = await stat(tempDirectory).then(
      () => true,
      () => false
    );
    return {
      ...turn(first({ moveHead: () => (moved = true), committed })),
      resume: async (prompt, resumeOptions) => {
        calls.push({ kind: "resume", prompt, resumeOptions });
        calls.at(-1).tempDirectoryExists = await stat(tempDirectory).then(
          () => true,
          () => false
        );
        return turn(resumed({ moveHead: () => (moved = true), committed }));
      },
    };
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () => (moved ? committed : startHead);
  harness.context.captureEvidence = async (item) => {
    harness.evidence.push(item);
    numbered += 1;
    return {
      path: `evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
      absolutePath: `/state/evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
    };
  };
  const continuations = [];
  harness.context.recordContinuation = async (continuation) =>
    continuations.push(structuredClone(continuation));
  return Object.assign(harness, { committed, calls, continuations });
}

const IMPLEMENTED =
  '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>';
const CONTINUATION_PROMPT =
  "You ended without a <factory-result>. Finish the task and emit exactly one <factory-result> block.";

test("a turn without a result block is resumed once, and the resumed turn's result and commit complete the phase", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "I will move on to the fixes next." }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
  });
  try {
    const result = await harness.runner.run("implementation", harness.context);
    assert.deepEqual(result, {
      result: "implemented",
      head: harness.committed,
      summary: "Added the loader.",
    });
    const resumes = harness.calls.filter((call) => call.kind === "resume");
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].prompt, CONTINUATION_PROMPT);
    assert.match(
      resumes[0].resumeOptions.logging.path,
      /check-retention-test-implementation-1-continuation\.raw\.log$/
    );
    assert.deepEqual(harness.continuations.at(-1), {
      kind: "missing",
      reason: "Agent output contained no <factory-result> block",
      evidence: [
        "evidence/check-retention-test/implementation-attempt-001-1.json",
        "evidence/check-retention-test/implementation-attempt-001-2.json",
      ],
    });
    // Each turn's returned run is its own evidence artifact.
    const returned = harness.evidence.filter((item) => item.returned);
    assert.deepEqual(
      returned.map((item) => item.returned.stdout),
      ["I will move on to the fixes next.", IMPLEMENTED]
    );
  } finally {
    await harness.cleanup();
  }
});

test("a commit from the first turn still counts when the resumed turn only reports the result", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return {
        stdout: "Committed; one more thing.",
        commits: [{ sha: committed }],
      };
    },
    resumed: () => ({ stdout: IMPLEMENTED }),
  });
  try {
    const result = await harness.runner.run("implementation", harness.context);
    assert.equal(result.head, harness.committed);
  } finally {
    await harness.cleanup();
  }
});

// Reviewers' real stdout for one turn each; see coordinator/fixtures/invalid-result.
const fixture = (name) =>
  readFile(
    new URL(`./fixtures/invalid-result/${name}`, import.meta.url),
    "utf8"
  );
const BLOCK_PRESENT_PROMPT =
  /A <factory-result> block was present but could not be used/;
// A resumed turn that makes the commit an implementation phase needs, then reports `stdout`.
const committingTurn =
  (stdout) =>
  ({ moveHead, committed }) => {
    moveHead();
    return { stdout, commits: [{ sha: committed }] };
  };
const resumePrompts = (harness) =>
  harness.calls.filter((call) => call.kind === "resume");

for (const [label, stdout, error] of [
  [
    "a result block with trailing text",
    '<factory-result>{"result":"implemented"}</summary></factory-result>',
    "Unexpected non-whitespace character after JSON at position 24",
  ],
  [
    "several result blocks",
    `${IMPLEMENTED}${IMPLEMENTED}`,
    "Agent output contained 2 <factory-result> blocks, expected one",
  ],
  [
    "a malformed result block followed by a valid one",
    `<factory-result>{"result":"implemented"</factory-result>${IMPLEMENTED}`,
    "Agent output contained 2 <factory-result> blocks, expected one",
  ],
]) {
  test(`${label} is resumed once with a prompt that quotes the error, and the error is the continuation reason`, async () => {
    const harness = await continuationHarness({
      first: () => ({ stdout }),
      resumed: ({ moveHead, committed }) => {
        moveHead();
        return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
      },
    });
    try {
      const result = await harness.runner.run(
        "implementation",
        harness.context
      );
      assert.equal(result.result, "implemented");
      const resumes = resumePrompts(harness);
      assert.equal(resumes.length, 1);
      assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
      assert.ok(resumes[0].prompt.includes(error));
      assert.doesNotMatch(resumes[0].prompt, /You ended without/);
      assert.equal(harness.continuations[0].kind, "invalid");
      // Newer Node versions append " (line 1 column N)" to the parse message.
      for (const { reason } of [
        harness.continuations[0],
        harness.continuations.at(-1),
      ])
        assert.ok(reason.startsWith(error), reason);
    } finally {
      await harness.cleanup();
    }
  });
}

test("issue 37's review turn (stray </summary>) is resumed once, and the prompt carries the parse error", async () => {
  const stdout = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.match(
      resumes[0].prompt,
      /Unexpected non-whitespace character after JSON at position 3308/
    );
    assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
    assert.doesNotMatch(resumes[0].prompt, /You ended without/);
  } finally {
    await harness.cleanup();
  }
});

test("the extra-brace review turn of --review-pr 90 is resumed, the recovered turn's result is returned, and both prompt and reason carry the parse error", async () => {
  const [first, recovered] = await Promise.all([
    fixture("pr-90-review-extra-brace.txt"),
    fixture("pr-90-review-recovered.txt"),
  ]);
  const harness = await continuationHarness({
    first: () => ({ stdout: first }),
    resumed: () => ({ stdout: recovered }),
  });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    assert.match(result.summary, /^Spec\n- D2: Writers and no-writers/);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    const position2674 =
      /Unexpected non-whitespace character after JSON at position 2674/;
    assert.match(resumes[0].prompt, position2674);
    assert.match(harness.continuations[0].reason, position2674);
    assert.match(harness.continuations.at(-1).reason, position2674);
  } finally {
    await harness.cleanup();
  }
});

test("a closing tag quoted inside a JSON string does not end the block, so the review reads as one valid result with no resume", async () => {
  const stdout = await fixture("issue-40-review-quoted-closing-tag.txt");
  const harness = await continuationHarness({ first: () => ({ stdout }) });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    assert.match(result.summary, /completionSignal: "<\/factory-result>"/);
    assert.equal(resumePrompts(harness).length, 0);
    assert.equal(harness.evidence[0].resultRead.blocks.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("the first turn's evidence records the error text, the kind and the raw text of every block found", async () => {
  const stdout = await fixture("pr-75-review-stray-summary.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const [firstTurn, resumedTurn] = harness.evidence;
    const { error, ...rest } = firstTurn.resultRead;
    assert.match(
      error,
      /^Unexpected non-whitespace character after JSON at position 2400/
    );
    assert.deepEqual(rest, {
      kind: "invalid",
      blocks: [stdout.match(/<factory-result>([\s\S]*?)<\/factory-result>/)[1]],
    });
    assert.deepEqual(resumedTurn.resultRead, {
      kind: "valid",
      blocks: ['{"result":"implemented","summary":"Added the loader."}'],
    });
  } finally {
    await harness.cleanup();
  }
});

test("several blocks are recorded as invalid in the evidence, with the count and every block", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: `${IMPLEMENTED}${IMPLEMENTED}` }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const { kind, error, blocks } = harness.evidence[0].resultRead;
    assert.equal(kind, "invalid");
    assert.equal(
      error,
      "Agent output contained 2 <factory-result> blocks, expected one"
    );
    assert.equal(blocks.length, 2);
  } finally {
    await harness.cleanup();
  }
});

const block = (json) => `<factory-result>${json}</factory-result>`;
// A fitting block, and the resumed turn that reports it, for each model phase.
const RESUMED_FOR = {
  implementation: committingTurn(IMPLEMENTED),
  correction: committingTurn(IMPLEMENTED),
  review: () => ({ stdout: block('{"result":"reviewed","summary":"Spec"}') }),
};

test("synthetic: a review block with result approved is invalid, resumed once, and the validation message is in the prompt and the continuation reason", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: block('{"result":"approved"}') }),
    resumed: RESUMED_FOR.review,
  });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
    assert.ok(resumes[0].prompt.includes("Unsupported phase result"));
    assert.equal(harness.continuations[0].kind, "invalid");
    assert.equal(
      harness.continuations[0].reason,
      "Unsupported review result: approved"
    );
    assert.equal(harness.evidence[0].resultRead.kind, "invalid");
  } finally {
    await harness.cleanup();
  }
});

test("synthetic: a question block without questions, with an empty array and with an empty string is each invalid, resumed once with its own message", async () => {
  const prompts = [CONTINUATION_PROMPT];
  for (const questions of [
    "",
    ',"questions":[]',
    ',"questions":[""]',
    ',"questions":"Which one?"',
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const harness = await continuationHarness({
      first: () => ({ stdout: block(`{"result":"question"${questions}}`) }),
      resumed: RESUMED_FOR.implementation,
    });
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await harness.runner.run("implementation", harness.context);
      const resumes = resumePrompts(harness);
      assert.equal(resumes.length, 1);
      assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
      assert.ok(resumes[0].prompt.includes(harness.continuations[0].reason));
      assert.equal(harness.continuations[0].kind, "invalid");
      prompts.push(resumes[0].prompt);
    } finally {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await harness.cleanup();
    }
  }
  // Each of the three cases, and a non-array, differs from the others and from the missing-block prompt.
  assert.equal(new Set(prompts).size, 5);
});

for (const phase of ["implementation", "review", "correction"]) {
  test(`synthetic: non-object JSON ([], "x", null) is invalid for the ${phase} phase and resumed once each`, async () => {
    for (const json of ["[]", '"x"', "null"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const harness = await continuationHarness({
        first: () => ({ stdout: block(json) }),
        resumed: RESUMED_FOR[phase],
      });
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await harness.runner.run(phase, harness.context);
        assert.equal(resumePrompts(harness).length, 1, json);
        assert.equal(harness.continuations[0].kind, "invalid", json);
        assert.equal(
          harness.continuations[0].reason,
          `${phase} phase must return a structured object`,
          json
        );
      } finally {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await harness.cleanup();
      }
    }
  });

  test(`a ${phase} block that parses and fits the shape is not resumed`, async () => {
    const harness = await continuationHarness({
      first: (turn) => ({
        ...RESUMED_FOR[phase](turn),
      }),
      resumed: () => assert.fail("must not be resumed"),
    });
    try {
      await harness.runner.run(phase, harness.context);
      assert.equal(resumePrompts(harness).length, 0);
      assert.equal(harness.continuations.length, 0);
    } finally {
      await harness.cleanup();
    }
  });
}

test("a turn with no block is resumed with the unchanged prompt and its evidence says it is missing", async () => {
  const stdout = await fixture("issue-78-review-no-block.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].prompt, CONTINUATION_PROMPT);
    assert.equal(harness.continuations[0].kind, "missing");
    assert.deepEqual(harness.evidence[0].resultRead, {
      kind: "missing",
      error: "Agent output contained no <factory-result> block",
      blocks: [],
    });
  } finally {
    await harness.cleanup();
  }
});

test("a resume that throws stays a failure for a present but invalid block too", async () => {
  const stdout = await fixture("pr-90-review-extra-brace.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: () => {
      throw new Error("codex exited with code 1");
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("review", harness.context),
      /Resuming the model after a turn with no valid result failed: codex exited with code 1/
    );
  } finally {
    await harness.cleanup();
  }
});

test("a resumed turn that still has no result fails the phase as before, keeps the model's commit and names both turns' evidence", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: "still no block", commits: [{ sha: committed }] };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /contained no <factory-result> block/);
        assert.match(
          error.message,
          /implementation-attempt-001-1\.json \(first turn\)/
        );
        assert.match(
          error.message,
          /implementation-attempt-001-2\.json \(resumed turn\)/
        );
        assert.equal(error.modelWork.head, harness.committed);
        return true;
      }
    );
    assert.equal(
      harness.calls.filter((call) => call.kind === "resume").length,
      1
    );
    assert.equal(harness.continuations.at(-1).evidence.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("a turn with a valid result is not resumed", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
    resumed: () => assert.fail("a valid result must not be resumed"),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.deepEqual(
      harness.calls.map((call) => call.kind),
      ["run"]
    );
    assert.deepEqual(harness.continuations, []);
  } finally {
    await harness.cleanup();
  }
});

test("the model session is captured, one iteration is requested and the resumed turn shares the first turn's agent TMPDIR until the phase ends", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const [run, resume] = harness.calls;
    assert.equal(run.options.agent.captureSessions, true);
    assert.ok(
      run.options.agent.buildInteractiveArgs({}).includes("gpt-6-luna")
    );
    assert.equal(
      harness.evidence.filter((item) => item.returnedState === "available")
        .length,
      2
    );
    for (const item of harness.evidence.filter(
      (candidateItem) => candidateItem.returnedState === "available"
    ))
      assert.deepEqual(item.modelSelection, {
        provider: "codex",
        model: "gpt-6-luna",
      });
    assert.equal(run.options.maxIterations, 1);
    // Sandcastle replays the first turn's options, agent included, for the resume; only the prompt and logging change.
    assert.deepEqual(Object.keys(resume.resumeOptions), ["logging"]);
    assert.ok(run.tempDirectoryExists);
    assert.ok(resume.tempDirectoryExists);
    await assert.rejects(stat(run.options.agent.env.TMPDIR), {
      code: "ENOENT",
    });
  } finally {
    await harness.cleanup();
  }
});

test("a source repository change made during the resumed turn fails the phase like one made in the first", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => {
      execFileSync("git", [
        "-C",
        harness.runner.sourceRepositoryPath,
        "tag",
        "planted-in-resume",
      ]);
      return { stdout: IMPLEMENTED };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => error.sourceGitChanges?.length === 1
    );
  } finally {
    await harness.cleanup();
  }
});

test("a guard rejection after the resumed turn still retains both turns' evidence", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => {
      execFileSync("git", [
        "-C",
        harness.runner.sourceRepositoryPath,
        "tag",
        "planted-in-resume",
      ]);
      return { stdout: IMPLEMENTED };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => error.sourceGitChanges?.length === 1
    );
    assert.deepEqual(
      harness.evidence
        .filter((item) => item.returned)
        .map((item) => item.returned.stdout),
      ["no block", IMPLEMENTED]
    );
    assert.equal(harness.continuations.at(-1).evidence.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("a guard rejection when the resumed turn returned nothing writes the unavailable marker for it", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => assert.fail("replaced below"),
  });
  const run = harness.runner.sandbox.run;
  harness.runner.sandbox.run = async (options) => {
    const first = await run(options);
    return {
      ...first,
      resume: async () => {
        execFileSync("git", [
          "-C",
          harness.runner.sourceRepositoryPath,
          "tag",
          "planted-in-resume",
        ]);
        throw new Error("codex exited 1");
      },
    };
  };
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => error.sourceGitChanges?.length === 1
    );
    const marker = harness.evidence.at(-1);
    assert.equal(marker.returned, undefined);
    assert.equal(marker.promptEvidence.form, "unavailable");
    assert.equal(harness.continuations.at(-1).evidence.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("a resume that throws is reported as a failed resume, caused by the first turn's missing result and naming its raw output", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: () => {
      throw new Error("codex exited with code 1");
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /resum\w* .*failed/i);
        assert.match(error.message, /codex exited with code 1/);
        assert.match(
          error.message,
          /first turn raw output: .*implementation-attempt-001-1\.json/
        );
        assert.match(
          error.cause.message,
          /^Agent output contained no <factory-result> block/
        );
        return true;
      }
    );
    const marker = harness.evidence.at(-1);
    assert.equal(marker.returned, undefined);
    assert.equal(marker.promptEvidence.form, "unavailable");
    assert.equal(harness.continuations.at(-1).evidence.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("an abort during the resumed turn ends the phase as an abort does, with evidence for both turns", async () => {
  const controller = new AbortController();
  const reason = new Error("operator cancelled");
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: () => {
      controller.abort(reason);
      throw reason;
    },
  });
  harness.context.signal = controller.signal;
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => error === reason
    );
    assert.deepEqual(
      harness.evidence
        .filter((item) => item.returned)
        .map((item) => item.returned.stdout),
      ["interim message"]
    );
    assert.equal(harness.evidence.at(-1).promptEvidence.form, "unavailable");
    assert.equal(harness.continuations.at(-1).evidence.length, 2);
    await assert.rejects(stat(harness.calls[0].options.agent.env.TMPDIR), {
      code: "ENOENT",
    });
  } finally {
    await harness.cleanup();
  }
});

test("the captured sessions tree is made owner-only after the phase", async () => {
  const sessions = await mkdtemp(join(tmpdir(), "factory-sessions-test-"));
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
  });
  harness.runner.codexSessionStorage = {
    hostSessionsDir: sessions,
    sandboxSessionsDir: sessions,
  };
  const nested = join(sessions, "2026", "11", "11");
  const run = harness.runner.sandbox.run;
  harness.runner.sandbox.run = async (options) => {
    await mkdir(nested, { recursive: true, mode: 0o755 });
    await writeFile(join(nested, "rollout.jsonl"), "{}\n", { mode: 0o644 });
    await chmod(nested, 0o755);
    await chmod(join(nested, "rollout.jsonl"), 0o644);
    return run(options);
  };
  try {
    await harness.runner.run("implementation", harness.context);
    for (const directory of [sessions, join(sessions, "2026"), nested])
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal((await stat(directory)).mode & 0o777, 0o700, directory);
    assert.equal(
      (await stat(join(nested, "rollout.jsonl"))).mode & 0o777,
      0o600
    );
  } finally {
    await harness.cleanup();
    await rm(sessions, { recursive: true, force: true });
  }
});

test("a failure after the model committed, other than the source git guard, keeps its summary and the head", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout:
      '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  harness.runner.readWorkingTreeStatus = async () =>
    harness.modelHasRun ? " M loader.mjs" : "";
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /left uncommitted changes/);
        assert.equal(error.sourceGitChanges, undefined);
        assert.equal(error.modelWork.head, harness.committed);
        assert.equal(error.modelWork.summary, "Added the loader.");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a phase whose model run throws after the head moved keeps the head", async () => {
  const harness = await committedModelHarness(async () => {
    throw new Error("idle timeout");
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.message === "idle timeout" &&
        error.modelWork.head === harness.committed
    );
  } finally {
    await harness.cleanup();
  }
});

test("a parse failure with an unmoved head records no model work but keeps the raw block", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout: '<factory-result>{"result":"question"}</summary></factory-result>',
    commits: [],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error instanceof InvalidResultError &&
        /did not contain valid JSON/.test(error.message) &&
        error.modelWork === undefined &&
        error.head === undefined &&
        error.blocks.length === 1 &&
        error.blocks[0] === '{"result":"question"}</summary>'
    );
  } finally {
    await harness.cleanup();
  }
});

test("a result with several blocks says how many, and names the raw-output evidence", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout:
      '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result><factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.blocks.length, 2);
        assert.match(
          error.message,
          /contained 2 <factory-result> blocks, expected one/
        );
        assert.ok(error.message.includes(harness.evidencePath));
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

// The whole chain an operator depends on: the real runner throws after the model ran with a moved head, the engine
// saves that in its state, and the ended-run report says the reviewer's commit is followed by its unusable result.
test("a review whose result is unreadable after the model committed ends needs-human and reaches the saved state and the report", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-e2e-state-"));
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout: '<factory-result>{"result":"approved"}</summary></factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  const startHead = await harness.runner.readHead();
  const comments = [];
  const client = {
    listComments: async () => comments,
    createComment: async (_issue, body) => {
      comments.push({ id: comments.length + 1, body });
      return comments.at(-1);
    },
  };
  const phaseRunner = {
    async run(phase, context) {
      if (phase === "implementation")
        return {
          result: "implemented",
          head: startHead,
          summary: "Added the loader.",
        };
      if (phase === "checks") return { result: "passed" };
      return harness.runner.run(phase, context);
    },
  };
  try {
    const ended = await runTask(task, phaseRunner, stateDirectory, {
      coordinatorIdentity: {
        commit: "a".repeat(40),
        dirty: false,
        dirtyDigest: null,
      },
      executionConfig: {
        runner: "sandcastle",
        model: "gpt-6-luna",
        branch: "factory/issue-44",
        checkCommands: [],
      },
      report: {
        repo: "owner/repo",
        issue: 7,
        reporter: createIssueReporter({
          credential: "scoped-test-credential",
          client,
        }),
      },
    });
    assert.equal(ended.status, "needs-human");
    assert.equal(ended.reasonKind, "invalid-result");
    assert.equal(ended.currentHead, harness.committed);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8")
    );
    assert.equal(
      saved.history.find((entry) => entry.phase === "review").modelWork.head,
      harness.committed
    );
    assert.match(
      comments.at(-1).body,
      new RegExp(
        `- Reviewer commit: ${harness.committed} \\(its result report was then unusable\\)`
      )
    );
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("issue 78's review with no block, resumed with still no block, fails the review phase at the engine seam", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-no-block-"));
  const interim = await fixture("issue-78-review-no-block.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: interim }),
    resumed: () => ({ stdout: "Still working on it." }),
  });
  const startHead = await harness.runner.readHead();
  const phaseRunner = {
    async run(phase, context) {
      if (phase === "implementation")
        return {
          result: "implemented",
          head: startHead,
          summary: "Added the loader.",
        };
      if (phase === "checks") return { result: "passed" };
      return harness.runner.run(phase, context);
    },
  };
  try {
    await assert.rejects(
      runTask(task, phaseRunner, stateDirectory, {
        coordinatorIdentity: {
          commit: "a".repeat(40),
          dirty: false,
          dirtyDigest: null,
        },
        executionConfig: {
          runner: "sandcastle",
          model: "gpt-6-luna",
          branch: "factory/issue-78",
          checkCommands: [],
        },
      }),
      /contained no <factory-result> block/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedPhase, "review");
    const review = saved.history.find((entry) => entry.phase === "review");
    assert.equal(review.status, "failed");
    assert.equal(review.continuation.kind, "missing");
    assert.equal(
      harness.calls.filter((call) => call.kind === "resume").length,
      1
    );
    assert.equal(resumePrompts(harness)[0].prompt, CONTINUATION_PROMPT);
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

// For tests that stub open(): checks run in a bare fake sandbox and no setup is involved.
function stubChecksSandbox(runner) {
  runner.taskSandboxes = { withChecks: async (use) => use({ name: "checks" }) };
}

// Stands in for open(): one fake sandbox serves as both the model and the checks sandbox.
function useSandbox(runner, sandbox) {
  runner.sandbox = sandbox;
  runner.taskSandboxes = {
    model: sandbox,
    withChecks: async (use) => use(sandbox),
    close: async () => {
      runner.sandbox = undefined;
      await sandbox.close();
    },
  };
}

// These runners have no real source repository; the guard has its own tests, so it passes work straight through.
function withoutGuard(runner) {
  runner.guard = { around: (work) => work() };
  return runner;
}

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

function makeRunner() {
  return withoutGuard(
    new SandcastlePhaseRunner({
      task,
      repositoryPath: "/repo",
      branch: "factory/check-test",
      model: "gpt-6-luna",
      codexHome: "/task/codex-home",
      checks: ["npm test"],
      diagnosticsDirectory: "/task/diagnostics",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
    })
  );
}

function runnerWith(extra) {
  return () =>
    new SandcastlePhaseRunner({
      task,
      repositoryPath: "/repo",
      branch: "factory/check-test",
      model: "gpt-6-luna",
      codexHome: "/task/codex-home",
      checks: ["npm test"],
      diagnosticsDirectory: "/task/diagnostics",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      ...extra,
    });
}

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

const promptDirectory = join(import.meta.dirname, "prompts");
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};

// The `{"result": ...}` examples a rendered prompt gives the model, as parsed JSON.
function resultExamples(prompt) {
  const examples = [];
  for (const match of prompt.matchAll(/\{"result":/gu)) {
    let depth = 0;
    let inString = false;
    for (let index = match.index; index < prompt.length; index += 1) {
      const character = prompt[index];
      if (inString) {
        if (character === "\\") index += 1;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        examples.push(JSON.parse(prompt.slice(match.index, index + 1)));
        break;
      }
    }
  }
  return examples;
}

// Replaces each `...` placeholder with a value a careful model would write. A body needs the PR template's
// headings, which the prompt itself receives as `prTemplate`, so it is filled from that.
function fillPlaceholders(value, key, prTemplate) {
  if (value === "...") return key === "prBody" ? prTemplate : `filled ${key}`;
  if (Array.isArray(value))
    return value.map((item) => fillPlaceholders(item, key, prTemplate));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        fillPlaceholders(item, name, prTemplate),
      ])
    );
  return value;
}

// A writers-on run whose `phaseUnderTest` goes through the real SandcastlePhaseRunner, with the model replaced
// by `reply` (stdout plus the commit it makes). Every other phase is a fixture, so the engine's own
// validation sees exactly what the real runner returned.
async function runWithRealRunner(phaseUnderTest, reply) {
  let current;
  let advances = 1;
  const nextHead = () => String(advances++).repeat(40);
  let pending;
  const harness = await agentPhaseHarness(async () => {
    const commit = pending.commit ? nextHead() : undefined;
    if (commit) current = commit;
    return {
      stdout: `<factory-result>${JSON.stringify(pending.result)}</factory-result>`,
      commits: commit ? [{ sha: commit }] : [],
      iterations: [{}],
    };
  });
  current = await harness.runner.readHead();
  harness.runner.readHead = async () => current;
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-real-runner-"));
  const calls = [];
  const published = new Map();
  const publication = {
    git: {
      remoteBranchSha: async ({ branch }) => published.get(branch) ?? null,
      publishBranch: async ({ branch, commit }) => {
        published.set(branch, commit);
        return { branch, commit };
      },
    },
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async (args) => {
        calls.push(["create", args]);
        return {
          number: 7,
          url: "https://example.invalid/pull/7",
          draft: true,
        };
      },
      updatePullRequest: async (args) => calls.push(["edit", args]),
      postReviewComment: async () => ({ id: 1 }),
      markReady: async ({ pullRequest }) => ({ ...pullRequest, draft: false }),
    },
  };
  let checkRuns = 0;
  const phaseRunner = {
    async run(phase, context) {
      if (phase === phaseUnderTest) {
        pending = reply(context);
        return harness.runner.run(phase, context);
      }

      if (phase === "implementation") {
        current = nextHead();
        return {
          result: "implemented",
          head: current,
          prTitle: "fixture: implementation title",
          prBody: "## Summary\nx\n## Evidence\nx\n## Merge Danger\nx",
        };
      }
      if (phase === "checks") {
        if (context.baseline) return { result: "passed" };
        checkRuns += 1;
        return phaseUnderTest === "correction" && checkRuns === 1
          ? { result: "failed", findings: ["check failed"] }
          : { result: "passed" };
      }
      return { result: "reviewed", head: current, reviewedHead: current };
    },
  };
  try {
    if (phaseUnderTest === "exploration") {
      const repo = harness.runner.sourceRepositoryPath;
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/owner/project.git",
      ]);
      const exitCode = await runExploreCommand(
        [
          "--repo",
          repo,
          "--issue",
          "9",
          "--runner",
          "sandcastle",
          "--model",
          "gpt-6-luna",
          "--codex-home",
          "/task/auth",
          "--state-dir",
          stateDirectory,
        ],
        {
          createExploreGithub: async () => ({
            identity: { mode: "gh-fallback", login: "fixture" },
            getIssue: async () => ({
              number: 9,
              title: "Startup",
              body: "Investigate startup",
            }),
            listComments: async () => [],
            createComment: async (_issue, body) => {
              calls.push(["comment", body]);
              return { id: 1 };
            },
          }),
          createPhaseRunner: async (_options, explorationTask) => {
            harness.runner.task = explorationTask;
            return phaseRunner;
          },
        }
      );
      const file = (await readdir(stateDirectory)).find((candidateFile) =>
        candidateFile.endsWith(".json")
      );
      return {
        state: JSON.parse(await readFile(join(stateDirectory, file), "utf8")),
        calls,
        exitCode,
      };
    }
    const state = await runTask(
      {
        id: "real-runner",
        title: "Task",
        request: "Do it.",
        input: { head: await harness.runner.readHead() },
      },
      phaseRunner,
      stateDirectory,
      { coordinatorIdentity, publication }
    );
    return { state, calls };
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("every phase prompt's result example is accepted through the real runner and coordinator, and its PR text reaches the run state", async () => {
  const phases = [];
  for (const file of await readdir(promptDirectory)) {
    if (!file.endsWith(".md") || file === "README.md") continue;
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      (await readFile(join(promptDirectory, file), "utf8")).includes(
        "<factory-result>"
      )
    )
      phases.push(file.slice(0, -".md".length));
  }
  assert.ok(phases.length >= 4, `found phase prompts: ${phases}`);
  const stops = { question: "needs-human" };

  const context = { currentHead: "1".repeat(40), findings: ["f"] };
  // The review prompt renders differently for a `--review-pr` run, which also hands it the existing PR text.
  const variants = phases.flatMap((phase) =>
    phase === "review"
      ? [
          { phase, name: phase, context },
          {
            phase,
            name: "review (--review-pr)",
            context: {
              ...context,
              reviewBase: "2".repeat(40),
              pullRequest: { title: "fix: existing", body: "Existing body." },
            },
          },
        ]
      : [{ phase, name: phase, context }]
  );

  for (const { phase, name, context: variantContext } of variants) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const built = await buildPhasePrompt(
      phase,
      { ...task, input: { head: "1".repeat(40) } },
      variantContext,
      ["npm test"]
    );
    const rendered = built.template.replace(
      /\{\{\s*(\w+)\s*\}\}/gu,
      (_, candidateName) => built.arguments[candidateName] ?? ""
    );
    const examples = resultExamples(rendered);
    assert.ok(examples.length > 0, `${name} prompt gives a result example`);
    for (const example of examples) {
      const filled = fillPlaceholders(
        example,
        undefined,
        built.arguments.prTemplate
      );
      const label = `${name} ${JSON.stringify(example)}`;
      // The engine reads PR text only from an implementation and a review commit, so correction's example has none.
      if (phase === "correction")
        assert.ok(
          !("prTitle" in example) && !("prBody" in example),
          `${label} carries no PR text`
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const { state } = await runWithRealRunner(phase, () => ({
        result: filled,
        commit:
          filled.result === "implemented" ||
          (phase === "review" && filled.prBody !== undefined),
      }));
      if (phase === "exploration") {
        assert.equal(state.investigationOutcome, filled.result, label);
        assert.equal(state.terminationReason, "normal", label);
        assert.equal(state.publication.status, "published", label);
      } else {
        assert.equal(
          state.status,
          stops[filled.result] ?? "human-review",
          `${label} ended ${state.status}: ${JSON.stringify(state.questions ?? state.blocker ?? "")}`
        );
      }
      // Wherever an example carries PR text, it must reach the run state.
      if (phase === "review" && filled.prBody !== undefined) {
        // A review edits the body only; the implementation title stays.
        assert.equal(state.prBody, filled.prBody, label);
        assert.equal(state.prTitle, "fixture: implementation title", label);
      } else if (filled.prTitle !== undefined) {
        assert.equal(state.prTitle, filled.prTitle, label);
        assert.equal(state.prBody, filled.prBody, label);
      }
    }
  }
});

test("a reviewer commit's PR text passes through the real runner into the run state and the PR edit", async () => {
  const { state, calls } = await runWithRealRunner("review", () => ({
    result: {
      result: "reviewed",
      summary: "Tightened it",
      prBody: "## Summary\nr\n## Evidence\nr\n## Merge Danger\nr",
    },
    commit: true,
  }));
  assert.equal(state.status, "human-review");
  assert.equal(state.prTitle, "fixture: implementation title");
  const edit = calls.find(([kind]) => kind === "edit");
  assert.equal("title" in edit[1], false);
  assert.match(edit[1].body, /## Summary\nr\n/u);
});

// Documented exception to "every invalid block is resumed once" (#100): with no session id Sandcastle returns no
// `resume`, so there is nothing to continue, and the invalid turn goes straight to the typed error.
test("an invalid result from a turn with no resume function is not resumed and rejects with the typed error of that one turn", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout: '<factory-result>{"result":"implemented"</factory-result>',
    commits: [],
    iterations: [{}],
  }));
  const continuations = [];
  harness.context.recordContinuation = async (continuation) =>
    continuations.push(continuation);
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.kind, "invalid");
        assert.equal(error.turns.length, 1);
        assert.deepEqual(error.blocks, ['{"result":"implemented"']);
        return true;
      }
    );
    assert.deepEqual(continuations, []);
  } finally {
    await harness.cleanup();
  }
});

for (const [name, stdout, accepted] of [
  [
    "accepted literal delimiter",
    block(
      JSON.stringify({
        result: "reviewed",
        summary: "literal </factory-result>",
      })
    ),
    true,
  ],
  ["invalid shape", block(JSON.stringify({ result: "unknown" })), false],
  ["malformed", block("{broken"), false],
  ["missing", "no result", false],
])
  test(`log presentation preserves raw warnings for ${name}`, async () => {
    const warning =
      "Run complete: reached 1 iteration(s) without completion signal.\n";
    const raw =
      warning +
      "model quoted the warning above\nother warning\nReached max iterations (1).\n" +
      warning;
    let rawPath;
    const h = await agentPhaseHarness(async (options) => {
      rawPath = options.logging.path;
      assert.equal(options.completionSignal, undefined);
      await writeFile(rawPath, raw);
      return { stdout, commits: [], iterations: [] };
    });
    h.runner.diagnosticsDirectory = h.runner.runtimeDirectory;
    try {
      const result = h.runner.run("review", h.context);
      if (accepted) await result;
      else await assert.rejects(result);
      assert.equal(await readFile(rawPath, "utf8"), raw);
      assert.equal((await stat(rawPath)).mode & 0o777, 0o600);
      assert.equal(
        await readFile(rawPath.replace(/\.raw\.log$/, ".log"), "utf8"),
        accepted ? raw.slice(0, -warning.length) : raw
      );
    } finally {
      await h.cleanup();
    }
  });

for (const resumed of [false, true]) {
  test(`guard failure retains native warning (resumed: ${resumed})`, async () => {
    const raw =
      "Run complete: reached 1 iteration(s) without completion signal.\n";
    const paths = [];
    const h = await agentPhaseHarness(async (options) => {
      paths.push(options.logging.path);
      await writeFile(options.logging.path, raw);
      return {
        stdout: resumed ? "no block" : IMPLEMENTED,
        commits: [],
        iterations: [],
        resume: async (_prompt, callOptions) => {
          paths.push(callOptions.logging.path);
          await writeFile(callOptions.logging.path, raw);
          return { stdout: IMPLEMENTED, commits: [], iterations: [] };
        },
      };
    });
    h.runner.diagnosticsDirectory = h.runner.runtimeDirectory;
    h.runner.guard = {
      around: async (work) => {
        await work();
        throw new Error("source git guard rejected");
      },
    };
    try {
      await assert.rejects(
        h.runner.run("implementation", h.context),
        /source git guard rejected/
      );
      assert.equal(paths.length, resumed ? 2 : 1);
      for (const path of paths) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        assert.equal(await readFile(path, "utf8"), raw, "raw");
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await readFile(path.replace(/\.raw\.log$/, ".log"), "utf8"),
          raw
        );
      }
    } finally {
      await h.cleanup();
    }
  });
}

for (const malformed of [
  `<factory-result>{"result":"reviewed","summary":"report"}</summary></factory-result>`,
  `<factory-result>{"result":"${"private-marker".repeat(2000)}"}</factory-result>`,
  `<factory-result>private-marker</factory-result>`,
]) {
  test(
    "invalid result feedback is bounded, actionable and excludes arbitrary output: " +
      malformed.slice(0, 60),
    async () => {
      const corrected = {
        result: "reviewed",
        summary: "original report",
        prTitle: "fix: retain title",
        prBody: "original body",
      };
      const stdout = `<factory-result>${JSON.stringify(corrected)}</factory-result>`;
      const harness = await continuationHarness({
        first: () => ({ stdout: malformed }),
        resumed: () => ({ stdout }),
      });
      try {
        const result = await harness.runner.run("review", harness.context);
        assert.equal(result.summary, corrected.summary);
        assert.equal("prTitle" in result, false);
        assert.equal(result.prBody, corrected.prBody);
        const [resume] = resumePrompts(harness);
        assert.equal(resumePrompts(harness).length, 1);
        assert.ok(resume.prompt.length < 2400);
        assert.doesNotMatch(resume.prompt, /private-marker/);
        assert.match(resume.prompt, /JSON.stringify/);
        assert.match(resume.prompt, /summary.*JSON string/);
        assert.match(resume.prompt, /Do not repeat/);
        assert.match(resume.prompt, /prBody/);
        assert.doesNotMatch(resume.prompt, /prTitle/);
        const example = resume.prompt.slice(
          resume.prompt.lastIndexOf("<factory-result>") +
            "<factory-result>".length,
          resume.prompt.lastIndexOf("</factory-result>")
        );
        assert.equal(JSON.parse(example).result, "reviewed");
        assert.equal(harness.evidence[0].returned.stdout, malformed);
        assert.equal(harness.evidence[1].returned.stdout, stdout);
        assert.equal(harness.evidence[0].resultRead.kind, "invalid");
      } finally {
        await harness.cleanup();
      }
    }
  );
}

for (const repeated of [false, true]) {
  test(`saved PR 215 review remains strict and retains both turns (repeated: ${repeated})`, async () => {
    const first = await fixture("pr-215-review-stray-summary.txt");
    const corrected = first.replace(
      "}</summary></factory-result>",
      "}</factory-result>"
    );
    const final = repeated ? first : corrected;
    const harness = await continuationHarness({
      first: () => ({ stdout: first }),
      resumed: () => ({ stdout: final }),
    });
    try {
      if (repeated) {
        await assert.rejects(
          harness.runner.run("review", harness.context),
          (error) => {
            assert.ok(error instanceof InvalidResultError);
            assert.equal(error.turns.length, 2);
            assert.deepEqual(error.commits, []);
            assert.equal(error.head, undefined);
            for (const turn of error.turns) {
              assert.match(turn.error, /after JSON/);
              assert.ok(turn.evidence.path);
              assert.ok(turn.blocks[0].endsWith("</summary>"));
            }
            return true;
          }
        );
      } else {
        const result = await harness.runner.run("review", harness.context);
        assert.equal(
          result.summary,
          JSON.parse(
            corrected.slice(
              "<factory-result>".length,
              corrected.indexOf("</factory-result>")
            )
          ).summary
        );
      }
      assert.equal(resumePrompts(harness).length, 1);
      assert.equal(harness.evidence[0].returned.stdout, first);
      assert.equal(harness.evidence[1].returned.stdout, final);
      assert.equal(harness.evidence[0].resultRead.kind, "invalid");
      assert.equal(
        harness.evidence[1].resultRead.kind,
        repeated ? "invalid" : "valid"
      );
    } finally {
      await harness.cleanup();
    }
  });
}
