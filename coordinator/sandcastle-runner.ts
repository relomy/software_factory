import { join, resolve } from "node:path";
import { writePrivate } from "./private-files.mjs";
import {
  createAgentTempDirectory,
  probeAgentSandbox,
} from "./sandcastle-runner/agent-phase-preflight.ts";
import { checkHostInputs } from "./sandcastle-runner/host-input-checks.ts";
import {
  readRunnerSettings,
  type RunnerSettings,
  type RunRepository,
} from "./sandcastle-runner/runner-settings.ts";
import {
  openTaskWorkspace,
  sourceGitGuard,
} from "./sandcastle-runner/task-workspace.ts";
import {
  execWithDeadline,
  prepareCheckEnvironment,
} from "./sandcastle-runner/check-execution.ts";
import { run, runAgentPhase } from "./sandcastle-runner/phase-execution.ts";
import { readClaudeToken } from "./provider-credentials.mjs";
import { closeExecution } from "./execution-cleanup.ts";
import type { openTaskSandboxes } from "./task-sandboxes.mjs";
import type { runAgentTurns } from "./sandcastle-runner/agent-turns.ts";

type Sandboxes = Awaited<ReturnType<typeof openTaskSandboxes>>;
// The sandbox as the runner uses it: `exec` for git and checks, `run` for a model turn.
type Sandbox = Parameters<typeof runAgentTurns>[0]["sandbox"] & Exec;
interface Exec {
  exec: (command: string) => Promise<{ exitCode: number; stdout: string }>;
}

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;
  // The constructor options, validated once (see runner-settings.ts); read through the getters below.
  #settings: RunnerSettings;
  // Fields the constructor sets from the settings. `declare` emits nothing: under type stripping a plain typed field
  // would become an own property (undefined) before the constructor runs. The three adapters stay assignable while
  // `browser-review-cli.test.ts` sets them on a runner the CLI built.
  declare createWorktree: RunnerSettings["createWorktree"];
  declare resolveGitTool: RunnerSettings["resolveGitTool"];
  declare sandboxProvider: unknown;
  declare sourceRepositoryPath: string;
  declare codexHome: string | undefined;
  declare runRepository: RunRepository | undefined;
  declare recordTaskWorkspace: RunnerSettings["recordTaskWorkspace"];
  declare phaseCounts: Map<string, number>;
  // Fields the open, close and guard paths assign.
  declare closing: boolean | undefined;
  declare closeOutcome: Promise<void> | undefined;
  declare sandbox: Sandbox | undefined;
  declare taskSandboxes: Sandboxes | undefined;
  declare cleanupFailure: unknown;
  declare guard: ReturnType<typeof sourceGitGuard> | undefined;
  declare gitToolPath: string;
  declare nativeExecutionStarted: boolean;

  constructor(options: Parameters<typeof readRunnerSettings>[0]) {
    const settings = readRunnerSettings(options);
    this.#settings = settings;
    this.createWorktree = settings.createWorktree;
    this.resolveGitTool = settings.resolveGitTool;
    this.sandboxProvider = settings.sandboxProvider;
    this.sourceRepositoryPath = settings.sourceRepositoryPath;
    this.codexHome = settings.codexHome;
    this.runRepository = settings.runRepository;
    this.recordTaskWorkspace = settings.recordTaskWorkspace;
    this.phaseCounts = new Map();
  }

  get task() {
    return this.#settings.task;
  }
  get runtimeDirectory() {
    return this.#settings.runtimeDirectory;
  }
  get branch() {
    return this.#settings.branch;
  }
  get modelSelection() {
    return this.#settings.modelSelection;
  }
  get model() {
    return this.#settings.model;
  }
  get checks() {
    return this.#settings.checks;
  }
  get exploration() {
    return this.#settings.exploration;
  }
  get commandTimeoutMs() {
    return this.#settings.commandTimeoutMs;
  }
  get deadlineMinutes() {
    return this.#settings.deadlineMinutes;
  }
  get diagnosticsDirectory() {
    return this.#settings.diagnosticsDirectory;
  }
  get runId() {
    return this.#settings.runId;
  }
  get cacheDirectory() {
    return this.#settings.cacheDirectory;
  }
  get codexSessionStorage() {
    return this.#settings.codexSessionStorage;
  }
  get findCodexSession() {
    return this.#settings.findCodexSession;
  }
  get claudeSessionStorage() {
    return this.#settings.claudeSessionStorage;
  }
  get openSourceGitGuard() {
    return this.#settings.openSourceGitGuard;
  }

  async run(phase: string, context: Parameters<typeof run>[2]) {
    return await run(this, phase, context);
  }

  // `discard` also removes the task worktree and branch that Sandcastle would keep (see `open`).
  // The engine supplies an independent run's repository with each phase. It becomes the root of everything this
  // runner does (worktrees, baselines, guards, hooks, mounts) before the first sandbox opens; the source checkout
  // the CLI named is never a fallback, and a sandbox already opened elsewhere cannot be moved into it.
  adoptRunRepository({
    runRepository,
    recordTaskWorkspace,
  }: {
    runRepository?: RunRepository;
    recordTaskWorkspace?: (path: string) => unknown;
  }) {
    if (!runRepository) return;
    const path = resolve(runRepository.repositoryPath);
    if (this.sandbox || this.runRepository) {
      if (this.runRepository?.repositoryPath !== runRepository.repositoryPath)
        throw new Error(
          `Phase runner is not rooted in run repository ${path}; refusing to continue in another repository`
        );
      return;
    }
    this.runRepository = runRepository;
    this.sourceRepositoryPath = path;
    this.recordTaskWorkspace ??= recordTaskWorkspace;
  }

  async close({ discard = false }: { discard?: boolean } = {}) {
    // Keep the handle and the original outcome. Native wrappers may make a second
    // close a no-op even when the first failed. Never reopen after cleanup starts.
    this.closing = true;
    this.closeOutcome ??= (async () => {
      await closeExecution(this.taskSandboxes, { discard });
      if (this.cleanupFailure) throw this.cleanupFailure;
      this.sandbox = undefined;
      this.taskSandboxes = undefined;
    })();
    return this.closeOutcome;
  }
  async open(
    signal?: AbortSignal,
    expectedHead = this.task.input.head,
    {
      recordSandboxHooks,
      recordSandcastleIgnore,
      observation,
    }: Partial<
      Pick<
        Parameters<typeof run>[2],
        "recordSandboxHooks" | "recordSandcastleIgnore" | "observation"
      >
    > = {}
  ) {
    if (this.closing)
      throw new Error("Execution cleanup has started; start a new run");
    if (this.sandbox) return;
    signal?.throwIfAborted();
    await checkHostInputs(this);
    await openTaskWorkspace(this, {
      settings: this.#settings,
      signal,
      expectedHead,
      recordSandboxHooks,
      recordSandcastleIgnore,
      observation,
    });
  }

  // The guard for the source checkout's git data (see source-git-guard.mjs), opened once per runner.
  sourceGitGuard() {
    return sourceGitGuard(this);
  }

  async readClaudeToken({
    validateOnly = false,
  }: { validateOnly?: boolean } = {}) {
    return readClaudeToken({
      claudeTokenFile: this.#settings.claudeTokenFile,
      sourceRepositoryPath: this.sourceRepositoryPath,
      runRepositorySourcePath: this.runRepository?.sourcePath,
      runtimeDirectory: this.runtimeDirectory,
      cacheDirectory: this.cacheDirectory,
      diagnosticsDirectory: this.diagnosticsDirectory,
      validateOnly,
    } as Parameters<typeof readClaudeToken>[0]);
  }

  async nativeFailure(
    error: unknown,
    signal: AbortSignal | undefined,
    phase: string,
    count: number
  ) {
    if (this.modelSelection.provider !== "claude") throw error;
    if (signal?.aborted)
      throw signal.reason ?? new Error("Claude invocation aborted");
    await this.writeDiagnostic(
      `${this.task.id}-${phase}-${count}-native-error.txt`,
      error instanceof Error ? error.message : String(error)
    );
    // Sandcastle can include launcher text and raw provider output in exceptions.
    // Its parser does not establish auth/quota/reset/transport classifications.
    throw new Error(
      "Claude invocation failed; inspect private diagnostics locally, verify subscription token expiry/revocation, requested model availability and connectivity; no provider fallback or additional retry"
    );
  }

  async prepareCheckEnvironment(
    sandbox: Parameters<typeof prepareCheckEnvironment>[1]
  ) {
    return await prepareCheckEnvironment(this, sandbox);
  }

  async runAgentPhase(
    phase: string,
    context: Parameters<typeof runAgentPhase>[2]
  ) {
    return await runAgentPhase(this, phase, context);
  }

  // Task-owned, owner-only agent TMPDIR beneath the writable runtime mount, created like the check temp roots.
  async createAgentTempDirectory() {
    return await createAgentTempDirectory(this);
  }

  // Fail before the model if git or a zsh heredoc cannot work with the agent's temporary directory.
  async probeAgentSandbox(tempDirectory: string) {
    return await probeAgentSandbox(this, tempDirectory);
  }

  async exec(command: string, sandbox: Exec = this.sandbox!) {
    const result = await sandbox.exec(command);
    if (result.exitCode !== 0) {
      throw new Error(
        `Sandbox command failed with code ${result.exitCode}: ${command}`
      );
    }
    return result;
  }

  async execWithDeadline(
    command: string,
    milliseconds: number,
    signal: AbortSignal | undefined,
    checkSandbox: Parameters<typeof execWithDeadline>[4]
  ) {
    return await execWithDeadline(
      this,
      command,
      milliseconds,
      signal,
      checkSandbox
    );
  }

  async readHead() {
    const result = await this.exec("git rev-parse HEAD");
    return result.stdout.trim();
  }

  async readWorkingTreeStatus() {
    const result = await this.exec(
      "git status --porcelain --untracked-files=all"
    );
    return result.stdout.trim();
  }

  async writeDiagnostic(name: string, contents: string) {
    const path = join(this.diagnosticsDirectory, name);
    writePrivate(path, contents);
  }
}
