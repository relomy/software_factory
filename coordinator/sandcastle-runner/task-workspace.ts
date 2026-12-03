// Blocks B and C of `open`: the git tool, the ignore file, the `PATH` swap, the sandboxes with their setup, the head
// and clean checks, and the discard of an unusable worktree. Private to `coordinator/sandcastle-runner.ts`.
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { gitChildEnv } from "../git-env.mjs";
import { createHostGitExecutor, ensureLocalBranch } from "../host-git-tool.mjs";
import {
  existingFiles,
  hostDarwinTempDirectory,
  nativeSandboxOptions,
} from "../native-sandbox-options.mjs";
import { observeSetup } from "../phase-observations.mjs";
import { DISALLOWED_PROVIDER_ENV } from "../provider-credentials.mjs";
import {
  describeSandboxHooks,
  provisionSandboxHooks,
} from "../sandbox-hooks.mjs";
import { ensureSandcastleIgnore } from "../sandcastle-ignore.mjs";
import type { privateGitSetup } from "../private-git-setup.ts";
import { openSourceGitGuard } from "../source-git-guard.mjs";
import { openTaskSandboxes } from "../task-sandboxes.mjs";
import type { configureRunner } from "./runner-configuration.ts";
import { writeSetupDiagnostic } from "./setup-diagnostics.ts";

// `openTaskSandboxes` is untyped JavaScript, so its parameter type reads as `never`: the fields come from here.
type RunnerFields = Parameters<typeof configureRunner>[0];
type SetupRecord = Parameters<typeof writeSetupDiagnostic>[1];
type Guard = ReturnType<typeof openSourceGitGuard>;
type Discard = { worktreePath: string; branch: string };
// `nativeSandboxOptions` infers `never[]` from the `[]` defaults of its paths and mounts, so they are typed so here.
type PathList = (directory: string, names: string[]) => Promise<never[]>;
type Outcome = ((outcome: unknown) => unknown) | undefined;
interface Options {
  signal: AbortSignal | undefined;
  expectedHead: string;
  recordSandboxHooks: Outcome;
  recordSandcastleIgnore: Outcome;
  observation: unknown;
}
// The runner members each function reads or `open` writes; the runner class satisfies these structurally. `sandbox`
// is read where it is used, because the browser review runner reassigns it.
type GitRunner = { gitToolPath: string; sourceRepositoryPath: string };
interface HooksRunner extends GitRunner {
  task: { id: string };
  runId: string | undefined;
  writeDiagnostic: (name: string, contents: string) => Promise<void>;
}
type GuardRunner = GitRunner & { branch: string; guard: Guard | undefined };
type Runner = HooksRunner &
  GuardRunner &
  Parameters<typeof writeSetupDiagnostic>[0] &
  Pick<RunnerFields, "createWorktree" | "sandboxProvider"> & {
    recordTaskWorkspace: ((path: string) => unknown) | undefined;
    task: { input: { head: string } };
    runRepository?: { sourcePath?: string; sourceCommonDirectory?: string };
    resolveGitTool: () => string;
    sourceGitGuard: () => Guard;
    requiresTerminationConfirmation: (provider: unknown) => boolean;
    nativeExecutionStarted: boolean;
    taskSandboxes: Awaited<ReturnType<typeof openTaskSandboxes>> | undefined;
    sandbox: unknown;
    setup: string[];
    createSetupPreparer: typeof privateGitSetup;
    runtimeDirectory: string;
    writerToken: string | undefined;
    commandTimeoutMs: number;
    cleanupFailure: unknown;
    codexHome: string | undefined;
    cacheDirectory: string;
    readHead: () => Promise<string>;
    readWorkingTreeStatus: () => Promise<string>;
    exec: (command: string) => Promise<{ stdout: string }>;
    close: (options: { discard: boolean }) => Promise<unknown>;
  };

export async function openTaskWorkspace(runner: Runner, options: Options) {
  const {
    signal,
    expectedHead,
    recordSandboxHooks,
    recordSandcastleIgnore,
    observation,
  } = options;
  const originalPath = process.env.PATH ?? "";
  const gitToolPath = runner.resolveGitTool();
  runner.gitToolPath = gitToolPath;
  ensureLocalBranch(
    runner.gitToolPath,
    runner.sourceRepositoryPath,
    runner.branch,
    runner.runRepository ? expectedHead : runner.task.input.head
  );
  // Before the first worktree: Sandcastle writes `.sandcastle/worktrees/` inside the source checkout.
  await prepareSandcastleIgnore(runner, recordSandcastleIgnore);
  process.env.PATH = `${dirname(gitToolPath)}:${originalPath}`;
  try {
    const { readOnlyMounts: sourceGitMounts, sandboxEnv: sourceGitEnv } =
      await runner.sourceGitGuard();
    const workspaceMetadataPaths = await (existingFiles as PathList)(
      runner.sourceRepositoryPath,
      ["pyproject.toml"]
    );
    const xcrunCachePath = (
      await existingFiles(hostDarwinTempDirectory(), ["xcrun_db"])
    )[0];
    runner.nativeExecutionStarted =
      runner.sandboxProvider === seatbelt ||
      runner.requiresTerminationConfirmation(runner.sandboxProvider);
    runner.taskSandboxes = await openTaskSandboxes({
      createWorktree: runner.createWorktree,
      worktree: {
        cwd: runner.sourceRepositoryPath,
        branch: runner.branch,
        baseBranch: expectedHead,
      },
      sandboxProvider: runner.sandboxProvider,
      setupCommands: runner.setup as never[],
      prepareSetup: runner.createSetupPreparer({
        sourcePath:
          runner.runRepository?.sourcePath ?? runner.sourceRepositoryPath,
        directory: `${runner.runtimeDirectory}-setup-inputs`,
        executeGit: createHostGitExecutor(gitToolPath),
        writerToken: runner.writerToken,
      }),
      setupTimeoutMs: runner.commandTimeoutMs,
      recordSetup: (record: SetupRecord) =>
        writeSetupDiagnostic(runner, record),
      recordModelSetup: (record: unknown) =>
        observeSetup(observation, "model", record),
      prepareWorktree: (worktreePath: string) =>
        prepareSandboxHooks(runner, worktreePath, recordSandboxHooks),
      signal,
      preserveWorktree:
        Boolean(runner.runRepository) || runner.nativeExecutionStarted,
      preserveBaselineWorktree: runner.nativeExecutionStarted,
      onCleanupFailure: (error: unknown) => {
        runner.cleanupFailure ??= error;
      },
      recordTaskWorkspace: runner.recordTaskWorkspace,
      discardWorktree: ({ worktreePath, branch }: Discard) =>
        discardWorktree(runner, { worktreePath, branch }),
      optionsFor: (scope: string) =>
        nativeSandboxOptions({
          codexHome: runner.codexHome,
          cacheDirectory: runner.cacheDirectory,
          runtimeDirectory: runner.runtimeDirectory,
          hostTemp: scope === "checks",
          workspaceMetadataPaths,
          xcrunCachePath,
          sourceGitMounts: sourceGitMounts as never[],
          sourceGitEnv,
          originalSourcePath: runner.runRepository?.sourcePath,
          originalSourceCommonDirectory:
            runner.runRepository?.sourceCommonDirectory,
        }),
    });
    runner.sandbox = runner.taskSandboxes.model;
  } finally {
    process.env.PATH = originalPath;
  }

  // Sandcastle keeps a dirty worktree and its branch on close; set when they are of no further use.
  let discardOnClose = false;
  try {
    signal?.throwIfAborted();
    const actualHead = await runner.readHead();
    if (actualHead !== expectedHead) {
      throw new Error(
        `Sandcastle worktree started at ${actualHead}, expected ${expectedHead}`
      );
    }
    const dirty = await runner.readWorkingTreeStatus();
    if (dirty && runner.runRepository)
      // A reopened run workspace holds work from before the interruption: never clean, reset or discard it.
      throw new Error(
        `The run repository's task workspace has uncommitted or untracked work, which is retained untouched:\n${dirty}`
      );
    if (dirty && runner.setup.length > 0) {
      // Setup output must be ignored before a new run can use this repository.
      discardOnClose = true;
      throw new Error(
        `Setup left uncommitted changes in the new worktree; the setup output must be gitignored:\n${dirty}`
      );
    }
    if (dirty) throw new Error("New Sandcastle worktree is not clean");
    const envResult = await runner.exec(
      `node -e 'process.stdout.write(JSON.stringify(${JSON.stringify(DISALLOWED_PROVIDER_ENV)}.filter((key)=>Boolean(process.env[key]))) )'`
    );
    const presentKeys = parseJson(
      envResult.stdout,
      "sandbox API-key preflight"
    );
    if (!Array.isArray(presentKeys) || presentKeys.length > 0) {
      throw new Error(
        "Sandbox environment contains disallowed provider configuration"
      );
    }
  } catch (error) {
    try {
      await runner.close({ discard: discardOnClose });
    } catch (closeError) {
      (error as { closeError?: string }).closeError = String(closeError);
    }
    throw error;
  }
}

// Records whether the source checkout ignores Sandcastle's own output (see sandcastle-ignore.mjs).
async function prepareSandcastleIgnore(
  runner: HooksRunner,
  recordSandcastleIgnore: Options["recordSandcastleIgnore"]
) {
  const outcome = await ensureSandcastleIgnore({
    repositoryPath: runner.sourceRepositoryPath,
    git: (cwd: string, ...args: string[]) =>
      execFileSync(runner.gitToolPath, args, {
        cwd,
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
  });
  await runner.writeDiagnostic(
    `${runner.task.id}-sandcastle-ignore-run-${runner.runId ?? "untracked"}.json`,
    `${JSON.stringify({ taskId: runner.task.id, ...outcome }, null, 2)}\n`
  );
  await recordSandcastleIgnore?.(outcome);
}

// The outcome goes to the diagnostics and the engine, so a model commit without the repository's hooks is never silent.
async function prepareSandboxHooks(
  runner: HooksRunner,
  worktreePath: string,
  recordSandboxHooks: Options["recordSandboxHooks"]
) {
  const outcome = await provisionSandboxHooks({
    sourcePath: runner.sourceRepositoryPath,
    worktreePath,
    git: (cwd: string, ...args: string[]) =>
      execFileSync(runner.gitToolPath, args, {
        cwd,
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
  });
  await runner.writeDiagnostic(
    `${runner.task.id}-sandbox-hooks-run-${runner.runId ?? "untracked"}.json`,
    `${JSON.stringify({ taskId: runner.task.id, ...outcome }, null, 2)}\n`
  );
  // Also on stderr, so an operator watching the run sees commits ran without hooks before the report is read.
  if (outcome.outcome === "unavailable")
    console.error(describeSandboxHooks(outcome));
  await recordSandboxHooks?.(outcome);
}

// Host-side removal of a throwaway worktree and its branch, each step tolerating "already gone", so the source
// checkout's refs end as they began.
function discardWorktree(runner: GitRunner, { worktreePath, branch }: Discard) {
  const git = (args: string[]) => {
    try {
      execFileSync(runner.gitToolPath, args, {
        cwd: runner.sourceRepositoryPath,
        stdio: "ignore",
        env: gitChildEnv(),
      });
    } catch {
      // Already removed by Sandcastle: nothing to do.
    }
  };
  if (worktreePath) git(["worktree", "remove", "--force", worktreePath]);
  git(["worktree", "prune"]);
  git(["branch", "-D", branch]);
}

// The guard for the source checkout's git data (see source-git-guard.mjs), opened once per runner.
export function sourceGitGuard(runner: GuardRunner) {
  runner.guard ??= openSourceGitGuard({
    git: (args: string[]) =>
      execFileSync(runner.gitToolPath, args, {
        cwd: runner.sourceRepositoryPath,
        encoding: "utf8",
        env: gitChildEnv(),
      }).trim(),
    taskBranch: runner.branch,
  });
  return runner.guard;
}

// The parse error stays as `cause`; the message does not repeat it.
function parseJson(text: string, description: string, where = ""): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`${description} did not contain valid JSON${where}`, {
      cause,
    });
  }
}
