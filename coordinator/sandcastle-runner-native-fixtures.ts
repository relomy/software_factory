import { existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { hostGit } from "./host-git.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  noModelTurnScripted,
  providerOptions,
} from "./sandcastle-runner-fakes.ts";
import type {
  CommandResult,
  FakeSandbox,
  PhaseContext,
  Provider,
  RunnerOptions,
  WorktreeSandbox,
} from "./sandcastle-runner-fakes.ts";
import { task } from "./sandcastle-runner-fixtures.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export type NativeFixture = Awaited<ReturnType<typeof nativeFixture>>;

export async function nativeFixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-native-"));
  const source = join(root, "source");
  const codexHome = join(root, "codex-home");
  createScratchRepo(source);
  hostGit(
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "seed",
  );
  const head = hostGit(source, "rev-parse", "main");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const claudeTokenFile = join(root, "claude-token");
  await writeFile(claudeTokenFile, "not-a-real-token", { mode: 0o600 });
  return { root, source, codexHome, claudeTokenFile, head };
}

// The fixture worktree hands out sandboxes built by `createSandbox`; Sandcastle's own worktree is not involved. `extra`
// adds options, and may replace the fixture worktree with its own `createWorktreeImpl`.
export function nativeRunner(
  fixture: NativeFixture,
  createSandbox: (request: { sandbox: unknown }) => Promise<WorktreeSandbox>,
  worktreeOptions: unknown[] = [],
  {
    provider = "claude",
    ...extra
  }: Partial<RunnerOptions> & {
    provider?: Provider;
  } = {},
) {
  return new SandcastlePhaseRunner({
    ...providerOptions(provider, fixture),
    ...extra,
    task: { ...task, input: { ...task.input, head: fixture.head } },
    repositoryPath: fixture.source,
    branch: "factory/native-test",
    checks: ["true"],
    diagnosticsDirectory: join(fixture.root, "diagnostics"),
    cacheDirectory: join(fixture.root, "cache"),
    runtimeDirectory: join(fixture.root, "runtime"),
    createWorktreeImpl:
      extra.createWorktreeImpl ??
      (async (options) => {
        worktreeOptions.push(options);
        // As a worktree with no path of its own gives the runner: the `cwd` it asked for.
        return {
          worktreePath: options.cwd ?? "",
          createSandbox,
          close: async () => {},
        };
      }),
    resolveGitTool: () =>
      execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
        env: gitChildEnv(),
      }).trim(),
    // seatbelt() refuses to construct off macOS; fixtures record the options instead.
    sandboxProvider: (options: unknown) => ({
      provider: "fixture-seatbelt",
      options,
    }),
  });
}

// The context these tests give a phase: the engine's `observation` and `recordSourceGitNotes` are left out, as they
// are in the engine's own unit tests, so the run reads neither.
type UnobservedContext = Omit<
  PhaseContext,
  "observation" | "recordSourceGitNotes"
>;

// Runs a phase with such a context. `run` is a method, so the real runner, which also takes those two fields, fits.
export function runPhase(
  runner: { run(phase: string, context: UnobservedContext): Promise<unknown> },
  phase: string,
  context: UnobservedContext,
) {
  return runner.run(phase, context);
}

// A model sandbox whose exec answers the runner's own git/env probes and records everything else, which succeeds with
// `setupResult`.
export function setupSandbox(
  fixture: { head: string },
  { setupResult = {} }: { setupResult?: Partial<CommandResult> } = {},
) {
  return fakeSandbox({
    head: fixture.head,
    answer: () => ({ exitCode: 0, stdout: "", stderr: "", ...setupResult }),
  });
}

// A sandbox whose setup command result can change between attempts, to show setup re-running on each attempt.
export function checksSetupSandbox(testFixture: { head: string }) {
  const sandbox: FakeSandbox & { setupExit: number; setupStdout: string } =
    Object.assign(
      fakeSandbox({
        head: testFixture.head,
        answer: (command: string) =>
          command === "npm ci"
            ? {
                exitCode: sandbox.setupExit,
                stdout: sandbox.setupStdout,
                stderr: "",
              }
            : { exitCode: 0, stdout: "", stderr: "" },
      }),
      { setupExit: 0, setupStdout: "" },
    );
  return sandbox;
}

export async function setupRunner(
  testFixture: NativeFixture,
  sandbox: FakeSandbox,
  { commandTimeoutMs }: { commandTimeoutMs?: number } = {},
) {
  const runner = nativeRunner(testFixture, async () => sandbox, [], {
    setup: ["npm ci"],
    ...(commandTimeoutMs ? { commandTimeoutMs } : {}),
  });
  await runner.open();
  sandbox.commands.length = 0;
  return runner;
}

// A real git worktree and a sandbox that really runs commands in it, so what setup leaves behind is real.
// Like Sandcastle, closing leaves the worktree (and its branch) in place. `beforeWorktree` runs as the worktree is
// asked for, before it exists.
export async function realGitRunner({
  setup,
  beforeWorktree = async () => {},
  logs = [],
  failure,
}: {
  setup: string[];
  beforeWorktree?: () => Promise<void>;
  // What Sandcastle logs as it opens the worktree, such as "Could not fetch from origin".
  logs?: string[];
  // Makes the worktree request fail after its logs, as Sandcastle does when it cannot create the worktree.
  failure?: Error;
}) {
  const testFixture = await nativeFixture();
  const worktreePath = join(testFixture.root, "worktree");
  const sandbox = {
    worktreePath,
    run: noModelTurnScripted,
    async exec(command: string) {
      const result = spawnSync("sh", ["-c", command], {
        cwd: worktreePath,
        encoding: "utf8",
      });
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    async close() {},
  };
  const createWorktreeImpl = async () => {
    await beforeWorktree();
    for (const line of logs) console.log(line);
    if (failure) throw failure;
    // A reused worktree is already on disk: Sandcastle adds none, and neither does the fixture.
    if (!existsSync(worktreePath))
      hostGit(
        testFixture.source,
        "worktree",
        "add",
        worktreePath,
        "factory/native-test",
      );
    return {
      worktreePath,
      createSandbox: async () => sandbox,
      close: async () => {},
    };
  };
  const runner = nativeRunner(testFixture, async () => sandbox, [], {
    setup,
    createWorktreeImpl,
  });
  const sourceGit = (...args: string[]) => hostGit(testFixture.source, ...args);
  return { fixture: testFixture, runner, worktreePath, sourceGit };
}

// The source's hooks directory is generated and ignored, as husky's is: only the host run of husky created it.
export async function sourceWithGeneratedHooks(testFixture: {
  source: string;
}) {
  const sourceGit = (...args: string[]) => hostGit(testFixture.source, ...args);
  await mkdir(join(testFixture.source, ".husky/_"), { recursive: true });
  await writeFile(
    join(testFixture.source, ".husky/_/pre-commit"),
    "#!/bin/sh\n",
    {
      mode: 0o755,
    },
  );
  await writeFile(
    join(testFixture.source, ".git/info/exclude"),
    ".husky/_\n",
    "utf8",
  );
  sourceGit("config", "core.hooksPath", ".husky/_");
}
