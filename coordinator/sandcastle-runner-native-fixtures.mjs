import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { task } from "./sandcastle-runner-fixtures.mjs";

export async function nativeFixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-native-"));
  const source = join(root, "source");
  const codexHome = join(root, "codex-home");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", source], {
    env: gitChildEnv(),
  });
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
