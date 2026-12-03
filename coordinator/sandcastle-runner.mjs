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
import { closeExecution } from "./execution-cleanup.mjs";

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;
  /** @param {{ setup?: unknown[] } & Record<string, unknown>} options */
  constructor(options) {
    configureRunner(this, options);
  }

  async run(phase, context) {
    return await run(this, phase, context);
  }

  // `discard` also removes the task worktree and branch that Sandcastle would keep (see `open`).
  // The engine supplies an independent run's repository with each phase. It becomes the root of everything this
  // runner does (worktrees, baselines, guards, hooks, mounts) before the first sandbox opens; the source checkout
  // the CLI named is never a fallback, and a sandbox already opened elsewhere cannot be moved into it.
  adoptRunRepository({ runRepository, recordTaskWorkspace }) {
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

  async close({ discard = false } = {}) {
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
    signal,
    expectedHead = this.task.input.head,
    { recordSandboxHooks, recordSandcastleIgnore, observation } = {}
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

  async readClaudeToken({ validateOnly = false } = {}) {
    return readClaudeToken({
      claudeTokenFile: this.claudeTokenFile,
      sourceRepositoryPath: this.sourceRepositoryPath,
      runRepositorySourcePath: this.runRepository?.sourcePath,
      runtimeDirectory: this.runtimeDirectory,
      cacheDirectory: this.cacheDirectory,
      diagnosticsDirectory: this.diagnosticsDirectory,
      validateOnly,
    });
  }

  async nativeFailure(error, signal, phase, count) {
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

  async prepareCheckEnvironment(sandbox) {
    return await prepareCheckEnvironment(this, sandbox);
  }

  async runAgentPhase(phase, context) {
    return await runAgentPhase(this, phase, context);
  }

  // Task-owned, owner-only agent TMPDIR beneath the writable runtime mount, created like the check temp roots.
  async createAgentTempDirectory() {
    return await createAgentTempDirectory(this);
  }

  // Fail before the model if git or a zsh heredoc cannot work with the agent's temporary directory.
  async probeAgentSandbox(tempDirectory) {
    return await probeAgentSandbox(this, tempDirectory);
  }

  async exec(command, sandbox = this.sandbox) {
    const result = await sandbox.exec(command);
    if (result.exitCode !== 0) {
      throw new Error(
        `Sandbox command failed with code ${result.exitCode}: ${command}`
      );
    }
    return result;
  }

  async execWithDeadline(command, milliseconds, signal, checkSandbox) {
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

  async writeDiagnostic(name, contents) {
    const path = join(this.diagnosticsDirectory, name);
    writePrivate(path, contents);
  }
}
