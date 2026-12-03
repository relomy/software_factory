// The task workspace: the repository the runner is rooted in, the host checks, the sandboxes on the task worktree with
// their setup, the source-git guard, the git reads in the model sandbox, and the close. It owns that state; the runner
// reads it through getters. Private to `coordinator/sandcastle-runner.ts`.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { closeExecution } from "../execution-cleanup.ts";
import { gitChildEnv } from "../git-env.mjs";
import { createHostGitExecutor, ensureLocalBranch } from "../host-git-tool.mjs";
import {
  existingFiles,
  hostDarwinTempDirectory,
  nativeSandboxOptions,
} from "../native-sandbox-options.mjs";
import { observeSetup } from "../phase-observations.mjs";
import { openTaskSandboxes } from "../task-sandboxes.mjs";
import { writeSetupDiagnostic } from "./diagnostics.ts";
import { checkHostInputs } from "./host-input-checks.ts";
import type { RunnerSettings, RunRepository } from "./runner-settings.ts";
import {
  discardWorktree,
  prepareSandboxHooks,
  prepareSandcastleIgnore,
  type OutcomeRecording,
  type SourceCheckout,
} from "./source-checkout.ts";
import { checkOpenedWorkspace } from "./workspace-checks.ts";

type SetupRecord = Parameters<typeof writeSetupDiagnostic>[1];
type Guard = ReturnType<RunnerSettings["openSourceGitGuard"]>;
type Sandboxes = Awaited<ReturnType<typeof openTaskSandboxes>>;
// `nativeSandboxOptions` infers `never[]` from the `[]` defaults of its paths and mounts, so they are typed so here.
type PathList = (directory: string, names: string[]) => Promise<never[]>;
type Outcome = ((outcome: unknown) => unknown) | undefined;
// The phase context's recorders and observation that opening the workspace reports to, as one record.
export interface WorkspaceRecorders {
  recordSandboxHooks?: Outcome;
  recordSandcastleIgnore?: Outcome;
  observation?: unknown;
}
// The adapters the sandboxes open with: the runner passes its own fields, which stay assignable (sandcastle-runner.ts).
export type SandboxAdapters = Pick<
  RunnerSettings,
  "createWorktree" | "resolveGitTool" | "sandboxProvider"
>;
// What the workspace calls on the runner: `exec`, which the browser review runner overrides, and the diagnostics.
interface RunnerCalls {
  exec: (command: string) => Promise<{ stdout: string }>;
  writeDiagnostic: OutcomeRecording["writeDiagnostic"];
}

export class TaskWorkspace<Sandbox> {
  #settings: RunnerSettings;
  #runner: RunnerCalls;
  #sourcePath: string;
  #runRepository: RunRepository | undefined;
  #recordTaskWorkspace: RunnerSettings["recordTaskWorkspace"];
  #codexHome: string | undefined;
  // Set as `open` starts, and read only after it.
  #gitToolPath!: string;
  #nativeExecutionStarted!: boolean;
  #guard: Guard | undefined;
  #sandbox: Sandbox | undefined;
  #taskSandboxes: Sandboxes | undefined;
  #closing = false;
  #closeOutcome: Promise<void> | undefined;
  #cleanupFailure: unknown;

  constructor(settings: RunnerSettings, runner: RunnerCalls) {
    this.#settings = settings;
    this.#runner = runner;
    this.#sourcePath = settings.sourceRepositoryPath;
    this.#runRepository = settings.runRepository;
    this.#recordTaskWorkspace = settings.recordTaskWorkspace;
    this.#codexHome = settings.codexHome;
  }

  get sourcePath() {
    return this.#sourcePath;
  }
  get runRepository() {
    return this.#runRepository;
  }
  get codexHome() {
    return this.#codexHome;
  }
  get gitToolPath() {
    return this.#gitToolPath;
  }
  get nativeExecutionStarted() {
    return this.#nativeExecutionStarted;
  }
  get taskSandboxes() {
    return this.#taskSandboxes;
  }
  // The model sandbox; the browser review runner swaps in its review sandbox while the reviewer runs.
  get sandbox() {
    return this.#sandbox;
  }
  set sandbox(sandbox: Sandbox | undefined) {
    this.#sandbox = sandbox;
  }

  // The engine supplies an independent run's repository with each phase. It becomes the root of everything this
  // runner does (worktrees, baselines, guards, hooks, mounts) before the first sandbox opens; the source checkout
  // the CLI named is never a fallback, and a sandbox already opened elsewhere cannot be moved into it.
  adopt({
    runRepository,
    recordTaskWorkspace,
  }: {
    runRepository?: RunRepository;
    recordTaskWorkspace?: (path: string) => unknown;
  }) {
    if (!runRepository) return;
    const path = resolve(runRepository.repositoryPath);
    if (this.#sandbox || this.#runRepository) {
      if (this.#runRepository?.repositoryPath !== runRepository.repositoryPath)
        throw new Error(
          `Phase runner is not rooted in run repository ${path}; refusing to continue in another repository`
        );
      return;
    }
    this.#runRepository = runRepository;
    this.#sourcePath = path;
    this.#recordTaskWorkspace ??= recordTaskWorkspace;
  }

  // In order: the host checks, the git tool, the local branch, the ignore file, the `PATH` swap, the guard's mounts and
  // the sandboxes with their setup; then the head, clean and environment checks, which close the workspace on failure.
  async open(
    signal: AbortSignal | undefined,
    expectedHead: string,
    recorders: WorkspaceRecorders,
    { createWorktree, resolveGitTool, sandboxProvider }: SandboxAdapters
  ) {
    if (this.#closing)
      throw new Error("Execution cleanup has started; start a new run");
    if (this.#sandbox) return;
    signal?.throwIfAborted();
    const settings = this.#settings;
    this.#codexHome = await checkHostInputs({
      ...settings,
      runRepository: this.#runRepository,
      sourceRepositoryPath: this.#sourcePath,
      codexHome: this.#codexHome,
    });
    const originalPath = process.env.PATH ?? "";
    const gitToolPath = resolveGitTool();
    this.#gitToolPath = gitToolPath;
    ensureLocalBranch(
      gitToolPath,
      this.#sourcePath,
      settings.branch,
      this.#runRepository ? expectedHead : settings.task.input.head
    );
    // Before the first worktree: Sandcastle writes `.sandcastle/worktrees/` inside the source checkout.
    await prepareSandcastleIgnore(
      this.#checkout(),
      this.#recording(),
      recorders.recordSandcastleIgnore
    );
    process.env.PATH = `${dirname(gitToolPath)}:${originalPath}`;
    try {
      const { readOnlyMounts: sourceGitMounts, sandboxEnv: sourceGitEnv } =
        await this.guard();
      const workspaceMetadataPaths = await (existingFiles as PathList)(
        this.#sourcePath,
        ["pyproject.toml"]
      );
      const xcrunCachePath = (
        await existingFiles(hostDarwinTempDirectory(), ["xcrun_db"])
      )[0];
      this.#nativeExecutionStarted =
        sandboxProvider === seatbelt ||
        settings.requiresTerminationConfirmation(sandboxProvider);
      this.#taskSandboxes = await openTaskSandboxes({
        createWorktree,
        worktree: {
          cwd: this.#sourcePath,
          branch: settings.branch,
          baseBranch: expectedHead,
        },
        sandboxProvider,
        setupCommands: settings.setup as never[],
        prepareSetup: settings.createSetupPreparer({
          sourcePath: this.#runRepository?.sourcePath ?? this.#sourcePath,
          directory: `${settings.runtimeDirectory}-setup-inputs`,
          executeGit: createHostGitExecutor(gitToolPath),
          writerToken: settings.writerToken,
        }),
        setupTimeoutMs: settings.commandTimeoutMs,
        recordSetup: (record: SetupRecord) =>
          writeSetupDiagnostic(settings, record),
        recordModelSetup: (record: unknown) =>
          observeSetup(recorders.observation, "model", record),
        prepareWorktree: (worktreePath: string) =>
          prepareSandboxHooks(
            this.#checkout(),
            this.#recording(),
            worktreePath,
            recorders.recordSandboxHooks
          ),
        signal,
        preserveWorktree:
          Boolean(this.#runRepository) || this.#nativeExecutionStarted,
        preserveBaselineWorktree: this.#nativeExecutionStarted,
        onCleanupFailure: (error: unknown) => {
          this.#cleanupFailure ??= error;
        },
        recordTaskWorkspace: this.#recordTaskWorkspace,
        discardWorktree: (worktree: Parameters<typeof discardWorktree>[1]) =>
          discardWorktree(this.#checkout(), worktree),
        optionsFor: (scope: string) =>
          nativeSandboxOptions({
            codexHome: this.#codexHome,
            cacheDirectory: settings.cacheDirectory,
            runtimeDirectory: settings.runtimeDirectory,
            hostTemp: scope === "checks",
            workspaceMetadataPaths,
            xcrunCachePath,
            sourceGitMounts: sourceGitMounts as never[],
            sourceGitEnv,
            originalSourcePath: this.#runRepository?.sourcePath,
            originalSourceCommonDirectory:
              this.#runRepository?.sourceCommonDirectory,
          }),
      });
      // `openTaskSandboxes` is untyped JavaScript: its model sandbox reads as `any`.
      this.#sandbox = this.#taskSandboxes.model as Sandbox;
    } finally {
      process.env.PATH = originalPath;
    }
    await checkOpenedWorkspace(
      {
        readHead: () => this.readHead(),
        readWorkingTreeStatus: () => this.readWorkingTreeStatus(),
        exec: this.#runner.exec,
        close: (options) => this.close(options),
      },
      {
        signal,
        expectedHead,
        reopened: Boolean(this.#runRepository),
        setupCommands: settings.setup.length,
      }
    );
  }

  // The guard for the source checkout's git data (see source-git-guard.mjs), opened once per runner.
  guard() {
    this.#guard ??= this.#settings.openSourceGitGuard({
      git: (args: string[]) =>
        execFileSync(this.#gitToolPath, args, {
          cwd: this.#sourcePath,
          encoding: "utf8",
          env: gitChildEnv(),
        }).trim(),
      taskBranch: this.#settings.branch,
    });
    return this.#guard;
  }

  async readHead() {
    const result = await this.#runner.exec("git rev-parse HEAD");
    return result.stdout.trim();
  }

  async readWorkingTreeStatus() {
    const result = await this.#runner.exec(
      "git status --porcelain --untracked-files=all"
    );
    return result.stdout.trim();
  }

  // `discard` also removes the task worktree and branch that Sandcastle would keep (see `open`).
  async close({ discard = false }: { discard?: boolean } = {}) {
    // Keep the handle and the original outcome. Native wrappers may make a second
    // close a no-op even when the first failed. Never reopen after cleanup starts.
    this.#closing = true;
    this.#closeOutcome ??= (async () => {
      await closeExecution(this.#taskSandboxes, { discard });
      if (this.#cleanupFailure) throw this.#cleanupFailure;
      this.#sandbox = undefined;
      this.#taskSandboxes = undefined;
    })();
    return this.#closeOutcome;
  }

  #checkout(): SourceCheckout {
    return { gitToolPath: this.#gitToolPath, sourcePath: this.#sourcePath };
  }

  #recording(): OutcomeRecording {
    const { task, runId } = this.#settings;
    return { task, runId, writeDiagnostic: this.#runner.writeDiagnostic };
  }
}
