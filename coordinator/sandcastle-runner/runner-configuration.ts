// What the runner's constructor does: validate the options in order, then wire the runner's fields from them. Private
// to `coordinator/sandcastle-runner.ts`.
import { join, resolve } from "node:path";
import { createWorktree, findCodexSessionOnHost } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { resolveCommandLineToolsGit } from "../host-git-tool.mjs";
import {
  assertModelSelection,
  resolveModelSelection,
} from "../model-selection.mjs";
import { privateGitSetup } from "../private-git-setup.ts";
import { openSourceGitGuard } from "../source-git-guard.mjs";

// One limit for every setup and check command, so a repo cannot tune it per command. The code that builds the runner
// may set another with the `commandTimeoutMs` option (the CLI does not; tests do, to time out in milliseconds).
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

// What the runner uses of the guard for the source checkout's git data (see source-git-guard.mjs): the mounts and env
// its sandboxes get, and the guarded region around a phase.
interface SourceGitGuard {
  readOnlyMounts: unknown[];
  sandboxEnv: Record<string, string>;
  around: <T>(
    work: () => Promise<T>,
    options: { onInformational?: unknown }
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

// Fakes in tests return less than a Sandcastle worktree, so the result is not typed.
type CreateWorktree = (
  options: Parameters<typeof createWorktree>[0]
) => Promise<unknown>;

// What the coordinator passes to the runner; the members without `?` are validated below.
interface Options {
  task: { id: string; request?: unknown; input?: { head: string } };
  repositoryPath: string | undefined;
  branch: string | undefined;
  model?: string;
  modelSelection?: { provider?: string; model?: string } | null;
  checksOnly?: boolean;
  codexHome?: string;
  claudeTokenFile?: string;
  checks: string[];
  setup?: unknown[];
  writerToken?: string;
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
  sandboxProvider?: unknown;
  requiresTerminationConfirmation?: (provider: unknown) => boolean;
  openSourceGitGuard?: OpenGuard;
}

// The 29 runner fields the constructor writes, and nothing else: the runner class satisfies this structurally.
interface Configured {
  task: Options["task"];
  sourceRepositoryPath: string;
  runtimeDirectory: string;
  createWorktree: CreateWorktree;
  resolveGitTool: typeof resolveCommandLineToolsGit;
  sandboxProvider: unknown;
  requiresTerminationConfirmation: (provider: unknown) => boolean;
  branch: string;
  modelSelection: Selection;
  model: string | undefined;
  codexHome: string | undefined;
  claudeTokenFile: string | undefined;
  checks: string[];
  setup: unknown[];
  writerToken: string | undefined;
  createSetupPreparer: typeof privateGitSetup;
  exploration: boolean;
  runRepository: unknown;
  recordTaskWorkspace: unknown;
  commandTimeoutMs: number;
  deadlineMinutes: number;
  diagnosticsDirectory: string;
  runId: string | undefined;
  cacheDirectory: string;
  phaseCounts: Map<string, number>;
  codexSessionStorage: { hostSessionsDir: string; sandboxSessionsDir: string };
  findCodexSession: (id: string) => unknown;
  claudeSessionStorage: { hostProjectsDir: string };
  openSourceGitGuard: OpenGuard;
}

export function configureRunner(
  runner: Configured,
  {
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
    commandTimeoutMs = COMMAND_TIMEOUT_MS,
    exploration = false,
    runRepository,
    recordTaskWorkspace,
    createWorktreeImpl = createWorktree,
    resolveGitTool = resolveCommandLineToolsGit,
    sandboxProvider = seatbelt,
    requiresTerminationConfirmation = () => false,
    openSourceGitGuard: openGuard = openSourceGitGuard,
  }: Options
) {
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

  runner.task = task;
  runner.sourceRepositoryPath = resolve(repositoryPath);
  runner.runtimeDirectory = resolve(runtimeDirectory);
  runner.createWorktree = createWorktreeImpl;
  runner.resolveGitTool = resolveGitTool;
  runner.sandboxProvider = sandboxProvider;
  runner.requiresTerminationConfirmation = requiresTerminationConfirmation;
  runner.branch = branch;
  runner.modelSelection = checksOnly
    ? null
    : modelSelection === undefined
      ? (resolveModelSelection as ResolveSelection)({
          runner: "sandcastle",
          model,
        })
      : (modelSelection as Selection);
  if (runner.modelSelection) assertModelSelection(runner.modelSelection);
  runner.model = runner.modelSelection?.model;
  runner.codexHome =
    checksOnly || runner.modelSelection?.provider === "claude"
      ? undefined
      : resolve(codexHome!);
  runner.claudeTokenFile = checksOnly ? undefined : claudeTokenFile;
  runner.checks = checks;
  runner.setup = setup;
  runner.writerToken = writerToken;
  runner.createSetupPreparer = createSetupPreparer;
  runner.exploration = exploration;
  runner.runRepository = runRepository;
  runner.recordTaskWorkspace = recordTaskWorkspace;
  runner.commandTimeoutMs = commandTimeoutMs;
  runner.deadlineMinutes = deadlineMinutes;
  runner.diagnosticsDirectory = resolve(diagnosticsDirectory);
  runner.runId = runId;
  runner.cacheDirectory = resolve(cacheDirectory);
  runner.phaseCounts = new Map();
  // Sandcastle resumes from the mounted task sessions directory.
  runner.codexSessionStorage = {
    hostSessionsDir: join(
      runner.codexHome ?? runner.runtimeDirectory,
      "sessions"
    ),
    sandboxSessionsDir: join(
      runner.codexHome ?? runner.runtimeDirectory,
      "sessions"
    ),
  };
  runner.findCodexSession = (id: string) =>
    findCodexSessionOnHost(id, runner.codexSessionStorage.hostSessionsDir);
  runner.claudeSessionStorage = {
    // Host capture must not be beneath a model-writable mount: a model could
    // otherwise redirect the native host copy through a symlink.
    hostProjectsDir: join(runner.diagnosticsDirectory, "claude-sessions"),
  };
  runner.openSourceGitGuard = openGuard;
}
