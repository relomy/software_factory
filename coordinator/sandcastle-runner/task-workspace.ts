// The task workspace: the repository the runner is rooted in, the host checks, the sandboxes on the task worktree with
// their setup, the source-git guard, the git reads in the model sandbox, and the close. It owns that state; the runner
// reads it through getters. Private to `coordinator/sandcastle-runner.ts`.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { closeExecution } from "../execution-cleanup.ts";
import { sweepLeftovers } from "../leftover-processes.ts";
import { installDotnetShim } from "../dotnet-shim.ts";
import { gnuSedDirectory } from "../gnu-sed.ts";
import { gitChildEnv } from "../git-env.ts";
import { createHostGitExecutor, ensureLocalBranch } from "../host-git-tool.ts";
import {
  existingFiles,
  hostDarwinTempDirectory,
  inputsDirectoryForScope,
  nativeSandboxOptions,
} from "../native-sandbox-options.ts";
import { observeSetup } from "../phase-observations.ts";
import type { PhaseContext } from "../run-task-types.ts";
import type { SetupDiagnostic } from "../sandbox-setup.ts";
import { openTaskSandboxes, type TaskWorktree } from "../task-sandboxes.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { checkHostInputs } from "./host-input-checks.ts";
import type {
  RunnerSettings,
  RunRepository,
  WorktreeSandbox,
} from "./runner-settings.ts";
import {
  discardWorktree,
  worktreeIsAt,
  prepareSandboxHooks,
  prepareSandcastleIgnore,
  type OutcomeRecording,
  type SourceCheckout,
} from "./source-checkout.ts";
import { gitShow, pathWithUv, type UvSelection } from "../uv-tools.ts";
import { checkOpenedWorkspace } from "./workspace-checks.ts";
import {
  findBranchWorktreeHead,
  observeWorktreeCreation,
} from "./workspace-reuse.ts";

type Guard = ReturnType<RunnerSettings["openSourceGitGuard"]>;
type SandboxOptions = ReturnType<typeof nativeSandboxOptions>;
type Sandboxes<Sandbox extends WorktreeSandbox> = Awaited<
  ReturnType<typeof openTaskSandboxes<Sandbox, SandboxOptions>>
>;
// The phase context's recorders and observation that opening the workspace reports to, as one record.
export type WorkspaceRecorders = Partial<
  Pick<
    PhaseContext,
    | "recordSandboxHooks"
    | "recordSandcastleIgnore"
    | "recordWorkspace"
    | "observation"
  >
>;
// The adapters the sandboxes open with: the runner passes its own fields, which stay assignable (sandcastle-runner.ts).
export type SandboxAdapters = Pick<
  RunnerSettings,
  "createWorktree" | "resolveGitTool" | "sandboxProvider"
>;
// The git command runner of the workspace's reads: the runner's `exec`, which the browser review runner overrides.
type Exec = (command: string) => Promise<{ stdout: string }>;

export class TaskWorkspace<Sandbox extends WorktreeSandbox> {
  #settings: RunnerSettings;
  #diagnostics: Diagnostics;
  #exec: Exec;
  #sourcePath: string;
  #runRepository: RunRepository | undefined;
  #uv: UvSelection | undefined;
  #recordTaskWorkspace: RunnerSettings["recordTaskWorkspace"];
  #codexHome: string | undefined;
  // Set as `open` starts, and read only after it.
  #gitToolPath!: string;
  #dotnetShimDirectory!: string;
  #gnuSedDirectory: string | undefined;
  #nativeExecutionStarted!: boolean;
  #guard: Guard | undefined;
  #sandbox: Sandbox | undefined;
  #taskSandboxes: Sandboxes<Sandbox> | undefined;
  #closing = false;
  #closeOutcome: Promise<void> | undefined;
  #cleanupFailure: unknown;
  // Every worktree the run created or reopened: with the runtime folder, the folders its leftover processes are
  // swept from (`sweepLeftovers`). The worktrees of update-branch are in the shared checkout, outside the runtime folder.
  #worktreePaths = new Set<string>();

  constructor(settings: RunnerSettings, diagnostics: Diagnostics, exec: Exec) {
    this.#settings = settings;
    this.#diagnostics = diagnostics;
    this.#exec = exec;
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
  // What goes first on the host PATH while a sandbox opens, since Seatbelt takes a sandbox's PATH from the host's:
  // the run's selected uv, then the `dotnet` shim, then the Git tool's directory. The checks and baseline sandboxes
  // open under it as each opens; the model's (in `open`) and the review sandbox open under `agentToolPath`, which is
  // this path with GNU `sed` first. Host-side commands never see either, because each swap is undone.
  get sandboxToolPath() {
    return pathWithUv(
      this.#uv,
      `${this.#dotnetShimDirectory}:${dirname(this.#gitToolPath)}`,
    );
  }
  // `sandboxToolPath` with GNU `sed` first, when installed: the model and review sandboxes, where an agent runs commands.
  get agentToolPath() {
    return this.#gnuSedDirectory
      ? `${this.#gnuSedDirectory}:${this.sandboxToolPath}`
      : this.sandboxToolPath;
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
  }: Pick<PhaseContext, "runRepository" | "recordTaskWorkspace">) {
    if (!runRepository) return;
    const path = resolve(runRepository.repositoryPath);
    if (this.#sandbox || this.#runRepository) {
      if (this.#runRepository?.repositoryPath !== runRepository.repositoryPath)
        throw new Error(
          `Phase runner is not rooted in run repository ${path}; refusing to continue in another repository`,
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
    expectedHead: string | undefined,
    recorders: WorkspaceRecorders,
    { createWorktree, resolveGitTool, sandboxProvider }: SandboxAdapters,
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
    const branchHead = this.#runRepository
      ? expectedHead
      : settings.task.input.head;
    ensureLocalBranch(
      gitToolPath,
      this.#sourcePath,
      settings.branch,
      branchHead,
    );
    // Before the first worktree: Sandcastle writes `.sandcastle/worktrees/` inside the source checkout.
    await prepareSandcastleIgnore(
      this.#checkout(),
      this.#recording(),
      recorders.recordSandcastleIgnore,
    );
    // The uv the starting commit's pin selects serves the whole run: provisioned before any sandbox opens, so an
    // unmeetable pin stops the run before a model call. Each sandbox's creation puts it first on this process's `PATH`
    // (`sandboxToolPath`), which is where Seatbelt takes a sandbox's `PATH` from.
    // The run's starting commit, not the head this phase continues from: a pin the run's own commits change never
    // takes effect.
    const startingCommit =
      this.#runRepository?.startingCommit ?? settings.task.input.head;
    // A task with no starting commit stops in `checkOpenedWorkspace`, which names that; there is no pin to read.
    const uv = startingCommit
      ? await settings.selectUv({
          show: gitShow(
            (args) =>
              execFileSync(gitToolPath, args, {
                cwd: this.#sourcePath,
                encoding: "utf8",
                env: gitChildEnv(),
                stdio: ["ignore", "pipe", "ignore"],
              }),
            startingCommit,
          ),
          signal,
        })
      : undefined;
    this.#uv = uv;
    this.#dotnetShimDirectory = installDotnetShim(settings.cacheDirectory);
    this.#gnuSedDirectory = gnuSedDirectory();
    process.env.PATH = `${this.sandboxToolPath}:${originalPath}`;
    try {
      const { readOnlyMounts: sourceGitMounts, sandboxEnv: sourceGitEnv } =
        await this.guard();
      const workspaceMetadataPaths = await existingFiles(this.#sourcePath, [
        "pyproject.toml",
      ]);
      const xcrunCachePath = (
        await existingFiles(hostDarwinTempDirectory(), ["xcrun_db"])
      )[0];
      this.#nativeExecutionStarted =
        sandboxProvider === seatbelt ||
        settings.requiresTerminationConfirmation(sandboxProvider);
      const createObserved = async (
        options: Parameters<typeof createWorktree>[0],
      ) => {
        let foundHead: string | null;
        try {
          foundHead = this.#findExistingWorktreeHead();
        } catch {
          // An unreadable listing is not a fresh worktree: leave the run unobserved.
          return createWorktree(options) as Promise<TaskWorktree<Sandbox>>;
        }
        return observeWorktreeCreation(
          { foundHead, expectedHead },
          () => createWorktree(options) as Promise<TaskWorktree<Sandbox>>,
          async (workspace) => recorders.recordWorkspace?.(workspace),
        );
      };
      this.#taskSandboxes = await openTaskSandboxes({
        createWorktree: async (
          options: Parameters<typeof createWorktree>[0],
        ) => {
          const created = await createObserved(options);
          if (created.worktreePath)
            this.#worktreePaths.add(created.worktreePath);
          return created;
        },
        worktree: {
          cwd: this.#sourcePath,
          branch: settings.branch,
          baseBranch: expectedHead,
        },
        sandboxProvider: sandboxProvider as (
          options: SandboxOptions,
        ) => unknown,
        sandboxToolPath: (scope: string) =>
          scope === "model" || scope === "review"
            ? this.agentToolPath
            : this.sandboxToolPath,
        setupCommands: settings.setup,
        prepareSetup: settings.createSetupPreparer({
          sourcePath: this.#runRepository?.sourcePath ?? this.#sourcePath,
          directory: `${settings.runtimeDirectory}-setup-inputs`,
          executeGit: createHostGitExecutor(gitToolPath),
          secrets: settings.secrets,
        }),
        setupTimeoutMs: settings.commandTimeoutMs,
        recordSetup: (record: SetupDiagnostic) =>
          this.#diagnostics.writeSetupRecord(
            record as SetupDiagnostic &
              Parameters<Diagnostics["writeSetupRecord"]>[0],
          ),
        recordModelSetup: (record: unknown) =>
          observeSetup(
            recorders.observation as Parameters<typeof observeSetup>[0],
            "model",
            record as Parameters<typeof observeSetup>[2],
          ),
        prepareWorktree: (worktreePath: string) =>
          prepareSandboxHooks(
            this.#checkout(),
            this.#recording(),
            worktreePath,
            recorders.recordSandboxHooks,
          ),
        signal,
        preserveWorktree:
          Boolean(this.#runRepository) || this.#nativeExecutionStarted,
        preserveBaselineWorktree: this.#nativeExecutionStarted,
        onCleanupFailure: (error: unknown) => {
          this.#cleanupFailure ??= error;
        },
        recordBaseCleanup: (note: string) =>
          this.#diagnostics.write(
            `${this.#settings.task.id}-review-base-cleanup-${randomUUID()}.txt`,
            `${note}\n`,
          ),
        recordTaskWorkspace: this.#recordTaskWorkspace,
        discardWorktree: (worktree: Parameters<typeof discardWorktree>[1]) =>
          discardWorktree(this.#checkout(), worktree),
        isAtRevision: (worktreePath: string, revision: string) =>
          worktreeIsAt(this.#checkout(), worktreePath, revision),
        optionsFor: (scope: string) =>
          nativeSandboxOptions({
            codexHome: this.#codexHome,
            cacheDirectory: settings.cacheDirectory,
            runtimeDirectory: settings.runtimeDirectory,
            hostTemp: scope === "checks",
            workspaceMetadataPaths,
            xcrunCachePath,
            sourceGitMounts: sourceGitMounts as Parameters<
              typeof nativeSandboxOptions
            >[0]["sourceGitMounts"],
            sourceGitEnv,
            originalSourcePath: this.#runRepository?.sourcePath,
            originalSourceCommonDirectory:
              this.#runRepository?.sourceCommonDirectory,
            diffBase: settings.diffBase,
            inputsDirectory: inputsDirectoryForScope(
              scope,
              settings.task.input.images,
            ),
          }),
      });
      this.#sandbox = this.#taskSandboxes.model;
    } finally {
      process.env.PATH = originalPath;
    }
    await checkOpenedWorkspace(
      {
        readHead: () => this.readHead(),
        readWorkingTreeStatus: () => this.readWorkingTreeStatus(),
        exec: this.#exec,
        close: (options) => this.close(options),
      },
      {
        signal,
        expectedHead,
        reopened: Boolean(this.#runRepository),
        setupCommands: settings.setup.length,
      },
    );
  }

  // The guard for the source checkout's git data (see source-git-guard.ts), opened once per runner.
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
    const result = await this.#exec("git rev-parse HEAD");
    return result.stdout.trim();
  }

  // The committed `CODING_STANDARDS.md` at the reviewed head, or "" when the repository has none.
  async readStandards() {
    const result = await this.#exec(
      "git show HEAD:CODING_STANDARDS.md 2>/dev/null || true",
    );
    return result.stdout;
  }

  async readWorkingTreeStatus() {
    const result = await this.#exec(
      "git status --porcelain --untracked-files=all",
    );
    // Only the end is trimmed: the first line's leading space is part of its status.
    return result.stdout.trimEnd();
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

  // The run's best-effort sweep of leftover processes in its own folders, noted in the private diagnostics (ADR 0008).
  sweepLeftovers() {
    return sweepLeftovers({
      folders: [this.#settings.runtimeDirectory, ...this.#worktreePaths],
      record: (note) =>
        this.#diagnostics.write(
          `${this.#settings.task.id}-leftover-processes-${randomUUID()}.txt`,
          `${note}\n`,
        ),
    });
  }

  // The head of a worktree already on the task branch, or null when there is none; throws when it cannot list them.
  #findExistingWorktreeHead() {
    return findBranchWorktreeHead(
      this.#gitToolPath,
      this.#sourcePath,
      this.#settings.branch,
    );
  }

  #checkout(): SourceCheckout {
    return { gitToolPath: this.#gitToolPath, sourcePath: this.#sourcePath };
  }

  #recording(): OutcomeRecording {
    return { taskId: this.#settings.task.id, diagnostics: this.#diagnostics };
  }
}
