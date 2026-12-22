// The fixture of the run repository phase tests: a scratch source checkout with a task-owned Codex home, its run
// repository, a runner built on the source checkout, and a fixture sandbox (no Seatbelt, no model).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeRunRepository,
  type RunRepositoryMetadata,
} from "./run-repository.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { noModelTurnScripted } from "./sandcastle-runner-fakes.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { gitChildEnv } from "./git-env.ts";

type RunnerOptions = ConstructorParameters<typeof SandcastlePhaseRunner>[0];
export type WorktreeOptions = Parameters<
  NonNullable<RunnerOptions["createWorktreeImpl"]>
>[0];

export interface PhaseFixture {
  root: string;
  source: string;
  codexHome: string;
  head: string;
  stateDirectory: string;
}

// The runner as these tests drive it. Each test's context holds only what that test sets, so `run` reads a partial
// context; a method's parameters are compared both ways, so the runner fits this view.
export type FixtureRunner = Omit<SandcastlePhaseRunner, "run"> & {
  run(phase: string, context: Partial<PhaseContext>): Promise<unknown>;
};

// What the fixture sandbox provider is handed: the mounts the runner grants.
export interface ProviderOptions {
  mounts: { hostPath: string }[];
}

interface FixtureSandbox {
  worktreePath: string;
  run(options: unknown): Promise<unknown>;
  exec(command: string): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  close(): Promise<void>;
}

interface RunnerRecords {
  worktrees: WorktreeOptions[];
  providers: ProviderOptions[];
  sandbox: FixtureSandbox;
  closes: string[];
}

export async function withFixture(
  body: (fixture: PhaseFixture) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-phase-roots-")),
  );
  try {
    const source = createScratchRepo(join(root, "source"));
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    await body({
      root,
      source,
      codexHome,
      head: git(source, "rev-parse", "main"),
      stateDirectory: join(root, "state"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function runRepositoryFor({
  root,
  source,
  head,
}: PhaseFixture): Promise<RunRepositoryMetadata> {
  let metadata: RunRepositoryMetadata | undefined;
  await initializeRunRepository({
    sourcePath: source,
    startingCommit: head,
    runId: "run-1",
    taskId: "phase-roots",
    taskRef: "refs/heads/factory/phase-roots",
    directory: join(root, "state", "runtime", "phase-roots"),
    git,
    record: (recorded) => {
      metadata = { ...recorded };
    },
  });
  assert.ok(metadata, "the run repository was recorded");
  return metadata;
}

// The CLI hands the runner the source checkout; the engine's context moves it into the run repository.
export function sourceRunner(
  fixture: PhaseFixture,
  { worktrees, providers, sandbox, closes }: RunnerRecords,
  extra: Partial<RunnerOptions> = {},
): FixtureRunner {
  return new SandcastlePhaseRunner({
    task: {
      id: "phase-roots",
      request: "Implement it.",
      input: { head: fixture.head },
    },
    repositoryPath: fixture.source,
    branch: "factory/phase-roots",
    model: "gpt-6-luna",
    codexHome: fixture.codexHome,
    checks: ["true"],
    setup: [],
    diagnosticsDirectory: join(fixture.root, "diagnostics"),
    cacheDirectory: join(fixture.root, "cache"),
    runtimeDirectory: join(fixture.root, "state", "runtime", "phase-roots"),
    createWorktreeImpl: async (options) => {
      worktrees.push(options);
      const worktreePath = join(fixture.root, `worktree-${worktrees.length}`);
      await mkdir(worktreePath);
      return {
        worktreePath,
        createSandbox: async () => sandbox,
        close: async () => closes.push(worktreePath),
      };
    },
    resolveGitTool: () =>
      execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
        env: gitChildEnv(),
      }).trim(),
    sandboxProvider: (options: ProviderOptions) => {
      providers.push(options);
      return { provider: "fixture-seatbelt", options };
    },
    ...extra,
  });
}

export const cleanSandbox = (head: string): FixtureSandbox => ({
  worktreePath: "/fake/worktree",
  run: noModelTurnScripted,
  async exec(command) {
    if (command === "git rev-parse HEAD")
      return { exitCode: 0, stdout: `${head}\n`, stderr: "" };
    if (command.startsWith("git status"))
      return { exitCode: 0, stdout: "", stderr: "" };
    // The check temp directory lives on the host under the runtime directory, as it does in a real sandbox.
    if (/^(?:mkdir -p|chmod 700) /u.test(command)) {
      execFileSync("sh", ["-c", command]);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "[]", stderr: "" };
  },
  async close() {},
});
