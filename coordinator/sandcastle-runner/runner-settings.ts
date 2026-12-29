// The runner's settings: the constructor options validated once, in order, and resolved into one immutable value.
// Private to `coordinator/sandcastle-runner.ts`.
import { join, resolve } from "node:path";
import { createWorktree, findCodexSessionOnHost } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { resolveCommandLineToolsGit } from "../host-git-tool.ts";
import { selectUvAtCommit } from "../uv-tools.ts";
import type { IssueImages } from "../issue-images.ts";
import {
  assertModelSelection,
  resolveModelSelection,
} from "../model-selection.ts";
import { privateGitSetup } from "../private-git-setup.ts";
import { openSourceGitGuard } from "../source-git-guard.ts";

// One limit for every setup and check command, so a repo cannot tune it per command. The code that builds the runner
// may set another with the `commandTimeoutMs` option (the CLI does not; tests do, to time out in milliseconds).
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

// What the runner uses of the guard for the source checkout's git data (see source-git-guard.ts): the mounts and env
// its sandboxes get, and the guarded region around a phase.
export interface SourceGitGuard {
  readOnlyMounts: unknown[];
  sandboxEnv: Record<string, string>;
  around: <T>(
    work: () => Promise<T>,
    options?: { onInformational?: (lines: string[]) => unknown },
  ) => Promise<T>;
}

// Opens that guard, once per runner; `git` runs in the source checkout. `openSourceGitGuard` in production; a test with
// no source checkout to guard passes one that runs the work unguarded.
type OpenGuard = (options: {
  git: (args: string[]) => string;
  taskBranch: string;
}) => Promise<SourceGitGuard>;

type Selection = { provider: string; model: string } | null;
// `resolveModelSelection` is untyped JavaScript and the typed lint reads its result as an error type; this is what it
// returns here.
type ResolveSelection = (options: {
  runner: string;
  model?: string;
}) => Selection;

// The worktree `createWorktree` returns, as the runner reads it (`task-sandboxes.ts` and the runner): the worktree's
// path, a sandbox on it and the close. A test fake that lacks one of these fails typecheck. Methods, not properties, so
// Sandcastle's own `Worktree`, whose `createSandbox` takes a `SandboxProvider` and whose `run` takes typed options,
// stays assignable. What `run` returns is `unknown` here: `agent-turns.ts` reads it as a model turn, and a test fake
// returns malformed turns on purpose to show that.
export interface RunnerWorktree {
  worktreePath: string;
  createSandbox(options: { sandbox: unknown }): Promise<WorktreeSandbox>;
  close(): Promise<unknown>;
}
export interface WorktreeSandbox {
  worktreePath: string;
  exec(
    command: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  run(options: never): Promise<unknown>;
  close(): Promise<unknown>;
}
type CreateWorktree = (
  options: Parameters<typeof createWorktree>[0],
) => Promise<RunnerWorktree>;

// The task the runner takes. `input` is required: the runner reads it.
type RunnerTask = {
  id: string;
  request?: unknown;
  // Optional because, with a run repository adopted, the runner seeds from `expectedHead` (the saved state's
  // `currentHead`), and publication-recovery tasks leave `input.head` unset. With neither `head` nor
  // `expectedHead`, `workspace-checks.ts` throws; the `origin/<branch>` fallback in `ensureLocalBranch` does not
  // rescue that.
  input: { head?: string; images?: IssueImages };
};

type TaskWithRequest = RunnerTask & { request: string };

function hasNonBlankRequest(task: RunnerTask): task is TaskWithRequest {
  return typeof task.request === "string" && task.request.trim().length > 0;
}

// What the coordinator passes to the runner. `readRunnerSettings` validates the required members below; of `task` it
// checks only `request`.
export interface Options {
  task: RunnerTask;
  // The run's diff base (coordinator/diff-base.ts), which every sandbox's commands see; none leaves it unset.
  diffBase?: string;
  repositoryPath: string | undefined;
  branch: string | undefined;
  model?: string;
  modelSelection?: { provider?: string; model?: string } | null;
  checksOnly?: boolean;
  codexHome?: string;
  claudeTokenFile?: string;
  checks: string[];
  setup?: unknown[];
  secrets?: () => readonly string[];
  createSetupPreparer?: typeof privateGitSetup;
  diagnosticsDirectory: string;
  runId?: string;
  cacheDirectory: string | undefined;
  runtimeDirectory: string | undefined;
  deadlineMinutes?: number;
  commandTimeoutMs?: number;
  exploration?: boolean;
  runRepository?: unknown;
  recordTaskWorkspace?: unknown;
  createWorktreeImpl?: CreateWorktree;
  resolveGitTool?: typeof resolveCommandLineToolsGit;
  selectUv?: typeof selectUvAtCommit;
  sandboxProvider?: unknown;
  requiresTerminationConfirmation?: (provider: unknown) => boolean;
  openSourceGitGuard?: OpenGuard;
}

// The settings value, read-only. `sourceRepositoryPath` and `codexHome` are as the options gave them, resolved: the task
// workspace adopts a run repository in place of the first and replaces the second by its real path when it opens.
export type RunnerSettings = Readonly<{
  task: TaskWithRequest;
  diffBase: string | undefined;
  sourceRepositoryPath: string;
  runtimeDirectory: string;
  createWorktree: CreateWorktree;
  resolveGitTool: typeof resolveCommandLineToolsGit;
  selectUv: typeof selectUvAtCommit;
  sandboxProvider: unknown;
  requiresTerminationConfirmation: (provider: unknown) => boolean;
  branch: string;
  // Null, and `model` undefined, for a checks-only runner: `run` asserts the selection before an agent phase reads it.
  modelSelection: { provider: string; model: string };
  model: string;
  codexHome: string | undefined;
  claudeTokenFile: string | undefined;
  checks: string[];
  setup: string[];
  secrets: () => readonly string[];
  createSetupPreparer: typeof privateGitSetup;
  exploration: boolean;
  runRepository: RunRepository | undefined;
  recordTaskWorkspace: ((path: string | undefined) => unknown) | undefined;
  commandTimeoutMs: number;
  deadlineMinutes: number;
  diagnosticsDirectory: string;
  runId: string | undefined;
  cacheDirectory: string;
  codexSessionStorage: { hostSessionsDir: string; sandboxSessionsDir: string };
  findCodexSession: (id: string) => Promise<unknown>;
  claudeSessionStorage: { hostProjectsDir: string };
  openSourceGitGuard: OpenGuard;
}>;

// The run repository the engine hands a phase, or the constructor option that names it.
export interface RunRepository {
  repositoryPath: string;
  sourcePath?: string;
  sourceCommonDirectory?: string;
  /** The commit the run started from, which decides the uv for the whole run. */
  startingCommit?: string;
}

export function readRunnerSettings({
  task,
  diffBase,
  repositoryPath,
  branch,
  model,
  modelSelection,
  checksOnly = false,
  codexHome,
  claudeTokenFile,
  checks,
  setup = [],
  secrets = () => [],
  createSetupPreparer = privateGitSetup,
  diagnosticsDirectory,
  runId,
  cacheDirectory,
  runtimeDirectory,
  deadlineMinutes = 15,
  commandTimeoutMs = COMMAND_TIMEOUT_MS,
  exploration = false,
  runRepository,
  recordTaskWorkspace,
  createWorktreeImpl = createWorktree,
  resolveGitTool = resolveCommandLineToolsGit,
  selectUv = selectUvAtCommit,
  sandboxProvider = seatbelt,
  requiresTerminationConfirmation = () => false,
  openSourceGitGuard: openGuard = openSourceGitGuard,
}: Options) {
  if (!hasNonBlankRequest(task)) {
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
      "Sandcastle execution requires --repo, --branch, --model, and task cache directory; Codex requires --codex-home; Claude requires --claude-token-file before execution",
    );
  }
  if (!runtimeDirectory)
    throw new Error(
      "Sandcastle execution requires a task-owned runtime directory",
    );
  if (
    !Array.isArray(checks) ||
    checks.some((command) => !command.trim()) ||
    (!exploration && checks.length === 0)
  ) {
    throw new Error(
      "Sandcastle execution requires check commands (from .factory.json) unless running Explore",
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

  // Resolved in the order the runner's fields were once assigned, so a failing resolution throws as it did.
  const sourceRepositoryPath = resolve(repositoryPath);
  const runtime = resolve(runtimeDirectory);
  const selection = checksOnly
    ? null
    : modelSelection === undefined
      ? (resolveModelSelection as ResolveSelection)({
          runner: "sandcastle",
          model,
        })
      : (modelSelection as Selection);
  if (selection) assertModelSelection(selection);
  const resolvedCodexHome =
    checksOnly || selection?.provider === "claude"
      ? undefined
      : resolve(codexHome!);
  const diagnostics = resolve(diagnosticsDirectory);
  const cache = resolve(cacheDirectory);
  // Sandcastle resumes from the mounted task sessions directory.
  const sessions = join(resolvedCodexHome ?? runtime, "sessions");
  const codexSessionStorage = {
    hostSessionsDir: sessions,
    sandboxSessionsDir: sessions,
  };
  return Object.freeze({
    task,
    diffBase,
    sourceRepositoryPath,
    runtimeDirectory: runtime,
    createWorktree: createWorktreeImpl,
    resolveGitTool,
    selectUv,
    sandboxProvider,
    requiresTerminationConfirmation,
    branch,
    modelSelection: selection as RunnerSettings["modelSelection"],
    model: selection?.model as string,
    codexHome: resolvedCodexHome,
    claudeTokenFile: checksOnly ? undefined : claudeTokenFile,
    checks,
    setup: setup as string[],
    secrets,
    createSetupPreparer,
    exploration,
    runRepository: runRepository as RunRepository | undefined,
    recordTaskWorkspace:
      recordTaskWorkspace as RunnerSettings["recordTaskWorkspace"],
    commandTimeoutMs,
    deadlineMinutes,
    diagnosticsDirectory: diagnostics,
    runId,
    cacheDirectory: cache,
    codexSessionStorage,
    findCodexSession: (id: string) =>
      findCodexSessionOnHost(id, codexSessionStorage.hostSessionsDir),
    claudeSessionStorage: {
      // Host capture must not be beneath a model-writable mount: a model could
      // otherwise redirect the native host copy through a symlink.
      hostProjectsDir: join(diagnostics, "claude-sessions"),
    },
    openSourceGitGuard: openGuard,
  });
}
