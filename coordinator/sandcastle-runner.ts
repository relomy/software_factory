import {
  createAgentTempDirectory,
  probeAgentSandbox,
} from "./sandcastle-runner/agent-phase-preflight.ts";
import {
  createDiagnostics,
  type Diagnostics,
} from "./sandcastle-runner/diagnostics.ts";
import {
  readRunnerSettings,
  type RunnerSettings,
  type WorktreeSandbox,
} from "./sandcastle-runner/runner-settings.ts";
import {
  TaskWorkspace,
  type WorkspaceRecorders,
} from "./sandcastle-runner/task-workspace.ts";
import {
  execWithDeadline,
  prepareCheckEnvironment,
} from "./sandcastle-runner/check-execution.ts";
import { run, runAgentPhase } from "./sandcastle-runner/phase-execution.ts";
import { readClaudeToken } from "./provider-credentials.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { runAgentTurns } from "./sandcastle-runner/agent-turns.ts";
import { errorMessageText } from "./error-output.ts";

// The sandbox as the runner uses it: `exec` for git and checks, `run` for a model turn,
// `worktreePath` for the worktree the sandbox operates in and `close`, which `task-sandboxes.ts` calls on close.
// `AssertAssignable` makes typecheck fail here when the runner's sandbox stops being assignable to the sandbox the test
// fakes are typed as (`WorktreeSandbox`, runner-settings.ts). A type only: nothing is emitted.
type AssertAssignable<Actual extends Expected, Expected> = Actual;
type Sandbox = AssertAssignable<
  Parameters<typeof runAgentTurns>[0]["sandbox"] &
    Exec & {
      worktreePath: string;
      close(): Promise<unknown>;
    },
  WorktreeSandbox
>;
// The sandbox a test fake hands the runner, for the fakes, which may not reach into `sandcastle-runner/`.
export type { WorktreeSandbox };
export { CLAUDE_DENIED_TOOLS } from "./sandcastle-runner/claude-agent.ts";
interface Exec {
  exec: (
    command: string,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;
  // The constructor options, validated once (see runner-settings.ts), the private diagnostics (diagnostics.ts) and the
  // task workspace, which owns the run repository, the sandboxes and the close (task-workspace.ts). Read by getters.
  #settings: RunnerSettings;
  #diagnostics: Diagnostics;
  #workspace: TaskWorkspace<Sandbox>;
  // Fields the constructor sets. `declare` emits nothing: under type stripping a plain typed field would become an own
  // property (undefined) before the constructor runs. The three adapters stay assignable while
  // `browser-review-cli.test.ts` sets them on a runner the CLI built.
  declare createWorktree: RunnerSettings["createWorktree"];
  declare resolveGitTool: RunnerSettings["resolveGitTool"];
  declare sandboxProvider: unknown;
  declare phaseCounts: Map<string, number>;

  constructor(options: Parameters<typeof readRunnerSettings>[0]) {
    const settings = readRunnerSettings(options);
    this.#settings = settings;
    this.createWorktree = settings.createWorktree;
    this.resolveGitTool = settings.resolveGitTool;
    this.sandboxProvider = settings.sandboxProvider;
    this.phaseCounts = new Map();
    this.#diagnostics = createDiagnostics(settings);
    this.#workspace = new TaskWorkspace(
      settings,
      this.#diagnostics,
      (command: string) => this.exec(command),
    );
  }

  get diagnostics() {
    return this.#diagnostics;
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
  get codexSessionStorage() {
    return this.#settings.codexSessionStorage;
  }
  get findCodexSession() {
    return this.#settings.findCodexSession;
  }
  get claudeSessionStorage() {
    return this.#settings.claudeSessionStorage;
  }
  // The source checkout, or the run repository once adopted.
  get sourceRepositoryPath() {
    return this.#workspace.sourcePath;
  }
  // The real path once the workspace has opened.
  get codexHome() {
    return this.#workspace.codexHome;
  }
  get gitToolPath() {
    return this.#workspace.gitToolPath;
  }
  get sandboxToolPath() {
    return this.#workspace.sandboxToolPath;
  }
  get nativeExecutionStarted() {
    return this.#workspace.nativeExecutionStarted;
  }
  get taskSandboxes() {
    return this.#workspace.taskSandboxes;
  }
  // Assignable: the browser review runner runs its reviewer in a review sandbox put here.
  get sandbox() {
    return this.#workspace.sandbox;
  }
  set sandbox(sandbox: Sandbox | undefined) {
    this.#workspace.sandbox = sandbox;
  }

  async run(phase: string, context: PhaseContext) {
    return await run(this, phase, context);
  }

  adoptRunRepository(context: Parameters<TaskWorkspace<Sandbox>["adopt"]>[0]) {
    this.#workspace.adopt(context);
  }

  // `discard` also removes the task worktree and branch that Sandcastle would keep.
  close(options?: { discard?: boolean }) {
    return this.#workspace.close(options);
  }
  // After `close`, from `closeExecution`: stops what the run left running in its own folders.
  sweepLeftovers() {
    return this.#workspace.sweepLeftovers();
  }
  async open(
    signal?: AbortSignal,
    expectedHead = this.task.input.head,
    recorders: WorkspaceRecorders = {},
  ) {
    await this.#workspace.open(signal, expectedHead, recorders, {
      createWorktree: this.createWorktree,
      resolveGitTool: this.resolveGitTool,
      sandboxProvider: this.sandboxProvider,
    });
  }

  // The guard for the source checkout's git data (see source-git-guard.ts), opened once per runner.
  sourceGitGuard() {
    return this.#workspace.guard();
  }

  async readClaudeToken({
    validateOnly = false,
  }: { validateOnly?: boolean } = {}) {
    return readClaudeToken({
      claudeTokenFile: this.#settings.claudeTokenFile,
      sourceRepositoryPath: this.sourceRepositoryPath,
      runRepositorySourcePath: this.#workspace.runRepository?.sourcePath,
      runtimeDirectory: this.runtimeDirectory,
      cacheDirectory: this.#settings.cacheDirectory,
      diagnosticsDirectory: this.diagnosticsDirectory,
      validateOnly,
    });
  }

  async nativeFailure(
    error: unknown,
    signal: AbortSignal | undefined,
    phase: string,
    count: number,
  ) {
    if (this.modelSelection.provider !== "claude") throw error;
    if (signal?.aborted)
      throw signal.reason ?? new Error("Claude invocation aborted");
    await this.writeDiagnostic(
      this.#diagnostics.nativeError(phase, count),
      errorMessageText(error),
    );
    // Sandcastle can include launcher text and raw provider output in exceptions.
    // Its parser does not establish auth/quota/reset/transport classifications.
    throw new Error(
      "Claude invocation failed; inspect private diagnostics locally, verify subscription token expiry/revocation, requested model availability and connectivity; no provider fallback or additional retry",
    );
  }

  async prepareCheckEnvironment(
    sandbox: Parameters<typeof prepareCheckEnvironment>[1],
  ) {
    return await prepareCheckEnvironment(this, sandbox);
  }

  async runAgentPhase(phase: string, context: PhaseContext) {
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
        `Sandbox command failed with code ${result.exitCode}: ${command}`,
      );
    }
    return result;
  }

  async execWithDeadline(
    command: string,
    milliseconds: number,
    signal: AbortSignal | undefined,
    checkSandbox: Parameters<typeof execWithDeadline>[4],
    keepWorkspace?: boolean,
  ) {
    return await execWithDeadline(
      this,
      command,
      milliseconds,
      signal,
      checkSandbox,
      keepWorkspace,
    );
  }

  readHead() {
    return this.#workspace.readHead();
  }

  readStandards() {
    return this.#workspace.readStandards();
  }

  readWorkingTreeStatus() {
    return this.#workspace.readWorkingTreeStatus();
  }

  writeDiagnostic(name: string, contents: string) {
    return this.#diagnostics.write(name, contents);
  }
}
