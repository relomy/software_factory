import { join, resolve } from "node:path";
import { writePrivate } from "./private-files.mjs";
import { createWorktree, findCodexSessionOnHost } from "@ai-hero/sandcastle";
import {
  resolveModelSelection,
  assertModelSelection,
} from "./model-selection.mjs";
import { privateGitSetup } from "./private-git-setup.ts";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

import { resolveCommandLineToolsGit } from "./host-git-tool.mjs";
import { runAgentTurns } from "./sandcastle-runner/agent-turns.ts";
import {
  createAgentTempDirectory,
  prepareAgentPhase,
  probeAgentSandbox,
} from "./sandcastle-runner/agent-phase-preflight.ts";
import { checkHostInputs } from "./sandcastle-runner/host-input-checks.ts";
import {
  openTaskWorkspace,
  sourceGitGuard,
} from "./sandcastle-runner/task-workspace.ts";
import {
  execWithDeadline,
  prepareCheckEnvironment,
  runChecks,
  runChecksIn,
} from "./sandcastle-runner/check-execution.ts";
import { readClaudeToken } from "./provider-credentials.mjs";
import { closeExecution } from "./execution-cleanup.mjs";
import { attachModelWork, finishPhase } from "./phase-outcome.mjs";

// One limit for every setup and check command, so a repo cannot tune it per command.
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;
  /** @param {{ setup?: unknown[] } & Record<string, unknown>} options */
  constructor({
    task,
    repositoryPath,
    branch,
    model,
    modelSelection,
    checksOnly = false,
    codexHome,
    claudeTokenFile,
    checks,
    setup = [],
    writerToken,
    createSetupPreparer = privateGitSetup,
    diagnosticsDirectory,
    runId,
    cacheDirectory,
    runtimeDirectory,
    deadlineMinutes = 15,
    exploration = false,
    runRepository,
    recordTaskWorkspace,
    createWorktreeImpl = createWorktree,
    resolveGitTool = resolveCommandLineToolsGit,
    sandboxProvider = seatbelt,
    requiresTerminationConfirmation = () => false,
  }) {
    if (typeof task.request !== "string" || task.request.trim().length === 0) {
      throw new Error("Sandcastle execution requires a non-empty task.request");
    }
    if (
      !repositoryPath ||
      !branch ||
      (!checksOnly &&
        ((!model && modelSelection !== null) ||
          (modelSelection?.provider !== "claude" && !codexHome))) ||
      !cacheDirectory
    ) {
      throw new Error(
        "Sandcastle execution requires --repo, --branch, --model, and task cache directory; Codex requires --codex-home; Claude requires --claude-token-file before execution"
      );
    }
    if (!runtimeDirectory)
      throw new Error(
        "Sandcastle execution requires a task-owned runtime directory"
      );
    if (
      !Array.isArray(checks) ||
      checks.some((command) => !command.trim()) ||
      (!exploration && checks.length === 0)
    ) {
      throw new Error(
        "Sandcastle execution requires check commands (from .factory.json) unless running Explore"
      );
    }
    if (
      !Array.isArray(setup) ||
      setup.some((command) => typeof command !== "string" || !command.trim())
    ) {
      throw new Error("Sandcastle setup commands must be non-blank strings");
    }
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(branch) ||
      branch.includes("..") ||
      branch.endsWith("/")
    ) {
      throw new Error("Branch must be a safe, explicit Git branch name");
    }

    this.task = task;
    this.sourceRepositoryPath = resolve(repositoryPath);
    this.runtimeDirectory = resolve(runtimeDirectory);
    this.createWorktree = createWorktreeImpl;
    this.resolveGitTool = resolveGitTool;
    this.sandboxProvider = sandboxProvider;
    this.requiresTerminationConfirmation = requiresTerminationConfirmation;
    this.branch = branch;
    this.modelSelection = checksOnly
      ? null
      : modelSelection === undefined
        ? resolveModelSelection({ runner: "sandcastle", model })
        : modelSelection;
    if (this.modelSelection) assertModelSelection(this.modelSelection);
    this.model = this.modelSelection?.model;
    this.codexHome =
      checksOnly || this.modelSelection?.provider === "claude"
        ? undefined
        : resolve(codexHome);
    this.claudeTokenFile = checksOnly ? undefined : claudeTokenFile;
    this.checks = checks;
    this.setup = setup;
    this.writerToken = writerToken;
    this.createSetupPreparer = createSetupPreparer;
    this.exploration = exploration;
    this.runRepository = runRepository;
    this.recordTaskWorkspace = recordTaskWorkspace;
    this.commandTimeoutMs = COMMAND_TIMEOUT_MS;
    this.deadlineMinutes = deadlineMinutes;
    this.diagnosticsDirectory = resolve(diagnosticsDirectory);
    this.runId = runId;
    this.cacheDirectory = resolve(cacheDirectory);
    this.phaseCounts = new Map();
    // Sandcastle resumes from the mounted task sessions directory.
    this.codexSessionStorage = {
      hostSessionsDir: join(
        this.codexHome ?? this.runtimeDirectory,
        "sessions"
      ),
      sandboxSessionsDir: join(
        this.codexHome ?? this.runtimeDirectory,
        "sessions"
      ),
    };
    this.findCodexSession = (id) =>
      findCodexSessionOnHost(id, this.codexSessionStorage.hostSessionsDir);
    this.claudeSessionStorage = {
      // Host capture must not be beneath a model-writable mount: a model could
      // otherwise redirect the native host copy through a symlink.
      hostProjectsDir: join(this.diagnosticsDirectory, "claude-sessions"),
    };
  }

  async run(phase, context) {
    const observation =
      this.modelSelection?.provider === "codex"
        ? context.observation
        : undefined;
    if (phase !== "checks") {
      assertModelSelection(this.modelSelection);
      if (
        context.modelSelection !== undefined &&
        (context.modelSelection?.provider !== this.modelSelection.provider ||
          context.modelSelection?.model !== this.modelSelection.model)
      )
        throw new Error(
          "Phase selection does not match the runner's saved requested identity"
        );
    }
    if (this.exploration && phase !== "exploration")
      throw new Error("Explore runner only supports exploration");
    this.adoptRunRepository(context);
    if (phase !== "checks" && this.modelSelection.provider === "claude")
      await this.readClaudeToken({ validateOnly: true });
    await this.open(context.signal, context.currentHead, {
      recordSandboxHooks: context.recordSandboxHooks,
      recordSandcastleIgnore: context.recordSandcastleIgnore,
      observation,
    });
    if (phase === "checks") {
      // Checks run model-authored code, so they get the same source-git detection as a model phase.
      const guard = await this.sourceGitGuard();
      await context.readyForFirstTurn?.();
      const aroundChecks = (work) =>
        guard.around(work, { onInformational: context.recordSourceGitNotes });
      // Baseline ref creation/retention belongs to the host, outside the guarded sandbox lifetime.
      return context.baseline
        ? await this.runChecks(context, aroundChecks, observation)
        : await aroundChecks(() =>
            this.runChecks(context, undefined, observation)
          );
    }
    if (
      !["implementation", "review", "correction", "exploration"].includes(phase)
    ) {
      throw new Error(`Unsupported Sandcastle phase: ${phase}`);
    }
    return await this.runAgentPhase(phase, { ...context, observation });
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

  // Every checks attempt runs in a checks sandbox of its own with the repo's setup run in it first; a baseline
  // run (`context.baseline`, `context.head` = the baseline commit) uses a throwaway worktree at that commit
  // instead. The task worktree is never touched. Failed setup is a failed result, so it is attributed like a check.
  async runChecks(context, aroundBaselineChecks, observation) {
    return await runChecks(this, context, aroundBaselineChecks, observation);
  }

  async runChecksIn(context, sandbox, observation, scope) {
    return await runChecksIn(this, context, sandbox, observation, scope);
  }

  async prepareCheckEnvironment(sandbox) {
    return await prepareCheckEnvironment(this, sandbox);
  }

  async runAgentPhase(phase, context) {
    const {
      beforeHead,
      built,
      boundary,
      logPath,
      continuationLogPath,
      preflightPath,
      modelLogging,
      invocationFailure,
    } = await prepareAgentPhase(this, phase, context);
    const { result, output } = await runAgentTurns(this, {
      phase,
      context,
      beforeHead,
      built,
      boundary,
      logPath,
      continuationLogPath,
      preflightPath,
      modelLogging,
      invocationFailure,
    });

    try {
      return await finishPhase(
        phase,
        { result, output, beforeHead },
        {
          readHead: () => this.readHead(),
          readWorkingTreeStatus: () => this.readWorkingTreeStatus(),
          summarizeUncommittedChanges: (status) =>
            this.summarizeUncommittedChanges(status),
        }
      );
    } catch (error) {
      await attachModelWork(error, phase, output, beforeHead, {
        readHead: () => this.readHead(),
      });
      throw error;
    }
  }

  // Task-owned, owner-only agent TMPDIR beneath the writable runtime mount, created like the check temp roots.
  async createAgentTempDirectory() {
    return await createAgentTempDirectory(this);
  }

  // Fail before the model if git or a zsh heredoc cannot work with the agent's temporary directory.
  async probeAgentSandbox(tempDirectory) {
    return await probeAgentSandbox(this, tempDirectory);
  }

  async summarizeUncommittedChanges(status) {
    const diffStat = (await this.exec("git diff --stat HEAD")).stdout.trim();
    const untracked = status
      .split("\n")
      .filter((line) => line.startsWith("??"));
    return [diffStat, ...untracked].filter(Boolean).join("\n");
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
