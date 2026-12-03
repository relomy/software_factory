import { join, resolve } from "node:path";
import { writePrivate } from "./private-files.mjs";
import {
  createAgentTempDirectory,
  probeAgentSandbox,
} from "./sandcastle-runner/agent-phase-preflight.ts";
import { checkHostInputs } from "./sandcastle-runner/host-input-checks.ts";
import { configureRunner } from "./sandcastle-runner/runner-configuration.ts";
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
import type { resolveCommandLineToolsGit } from "./host-git-tool.mjs";
import type { openTaskSandboxes } from "./task-sandboxes.mjs";
import type { privateGitSetup } from "./private-git-setup.ts";
import type { runAgentTurns } from "./sandcastle-runner/agent-turns.ts";

type Selection = { provider: string; model: string } | null;
type Task = { id: string; request: unknown; input: { head: string } };
type Sandboxes = Awaited<ReturnType<typeof openTaskSandboxes>>;
// The sandbox as the runner uses it: `exec` for git and checks, `run` for a model turn.
type Sandbox = Parameters<typeof runAgentTurns>[0]["sandbox"] & Exec;
interface Exec {
  exec: (command: string) => Promise<{ exitCode: number; stdout: string }>;
}
// The run repository the engine hands a phase; `adoptRunRepository` stores it.
interface RunRepository {
  repositoryPath: string;
  sourcePath?: string;
  sourceCommonDirectory?: string;
}

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;
  // Fields `configureRunner` assigns. `declare` emits nothing: under type stripping a plain typed field would become
  // an own property (undefined) before the constructor runs.
  declare task: Task;
  declare sourceRepositoryPath: string;
  declare runtimeDirectory: string;
  declare createWorktree: Parameters<
    typeof configureRunner
  >[0]["createWorktree"];
  declare resolveGitTool: typeof resolveCommandLineToolsGit;
  declare sandboxProvider: unknown;
  declare requiresTerminationConfirmation: (provider: unknown) => boolean;
  declare branch: string;
  declare modelSelection: Selection & object;
  declare model: string;
  declare codexHome: string;
  declare claudeTokenFile: string | undefined;
  declare checks: string[];
  declare setup: string[];
  declare writerToken: string | undefined;
  declare createSetupPreparer: typeof privateGitSetup;
  declare exploration: boolean;
  declare runRepository: RunRepository | undefined;
  declare recordTaskWorkspace: ((path: string) => unknown) | undefined;
  declare commandTimeoutMs: number;
  declare deadlineMinutes: number;
  declare diagnosticsDirectory: string;
  declare runId: string;
  declare cacheDirectory: string;
  declare phaseCounts: Map<string, number>;
  declare codexSessionStorage: {
    hostSessionsDir: string;
    sandboxSessionsDir: string;
  };
  declare findCodexSession: (id: string) => Promise<unknown>;
  declare claudeSessionStorage: { hostProjectsDir: string };
  declare openSourceGitGuard: Parameters<
    typeof configureRunner
  >[0]["openSourceGitGuard"];
  // Fields the open, close and guard paths assign.
  declare closing: boolean | undefined;
  declare closeOutcome: Promise<void> | undefined;
  declare sandbox: Sandbox | undefined;
  declare taskSandboxes: Sandboxes | undefined;
  declare cleanupFailure: unknown;
  declare guard: ReturnType<typeof sourceGitGuard> | undefined;
  declare gitToolPath: string;
  declare nativeExecutionStarted: boolean;

  constructor(options: Parameters<typeof configureRunner>[1]) {
    configureRunner(this, options);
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
      claudeTokenFile: this.claudeTokenFile,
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
