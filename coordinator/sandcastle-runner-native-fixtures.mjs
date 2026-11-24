import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { task } from "./sandcastle-runner-fixtures.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export async function nativeFixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-native-"));
  const source = join(root, "source");
  const codexHome = join(root, "codex-home");
  createScratchRepo(source);
  execFileSync(
    "git",
    [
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
    ],
    { env: gitChildEnv() }
  );
  const head = execFileSync("git", ["-C", source, "rev-parse", "main"], {
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  return { root, source, codexHome, head };
}

// The fixture worktree hands out sandboxes built by `createSandbox`; Sandcastle's own worktree is not involved.
export function nativeRunner(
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
      execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
        env: gitChildEnv(),
      }).trim(),
    // seatbelt() refuses to construct off macOS; fixtures record the options instead.
    sandboxProvider: (options) => ({ provider: "fixture-seatbelt", options }),
  });
}

// A model sandbox whose exec answers the runner's own git/env probes and records everything else.
export function setupSandbox(fixture, { setupResult = {} } = {}) {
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

// A sandbox whose setup command result can change between attempts, to show setup re-running on each attempt.
export function checksSetupSandbox(testFixture) {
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

export async function setupRunner(
  testFixture,
  sandbox,
  { commandTimeoutMs } = {}
) {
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

// A real git worktree and a sandbox that really runs commands in it, so what setup leaves behind is real.
// Like Sandcastle, closing leaves the worktree (and its branch) in place.
export async function realGitRunner({ setup }) {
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
      { stdio: "ignore", env: gitChildEnv() }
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
      env: gitChildEnv(),
    });
  return { fixture: testFixture, runner, worktreePath, sourceGit };
}

// The source's hooks directory is generated and ignored, as husky's is: only the host run of husky created it.
export async function sourceWithGeneratedHooks(testFixture) {
  const sourceGit = (...args) =>
    execFileSync("git", ["-C", testFixture.source, ...args], {
      encoding: "utf8",
      env: gitChildEnv(),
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
