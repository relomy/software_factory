// Fakes for the sandcastle runner's own seams, so a test builds a runner with constructor options only and never
// replaces a member on it: a scratch source repository with a task-owned Codex home, a fake worktree factory
// (`createWorktreeImpl`) that hands out fake sandboxes, and a fake sandbox that answers the runner's own git,
// environment and temp-directory commands and records every command it receives.
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { hostGit as runHostGit } from "./host-git.ts";
import type {
  SandcastlePhaseRunner,
  WorktreeSandbox,
} from "./sandcastle-runner.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export type RunnerOptions = ConstructorParameters<
  typeof SandcastlePhaseRunner
>[0];
type CreateWorktreeImpl = NonNullable<RunnerOptions["createWorktreeImpl"]>;
export type { WorktreeSandbox };
// What the engine hands a phase; the runner reads only part of it.
export type PhaseContext = Parameters<SandcastlePhaseRunner["run"]>[1];

// The provider a runner fixture runs as. Claude is the factory's default (`DEFAULT_MODELS`); a test that depends on
// the provider runs on both.
export type Provider = "claude" | "codex";
export const PROVIDERS: readonly Provider[] = ["claude", "codex"];
const CODEX_MODEL = "gpt-6-luna";

// The runner options that make a run `provider`'s: the model production uses for Claude (from `DEFAULT_MODELS`), and the
// credential the provider reads, a Claude token file or a Codex home. Nothing else of the other provider is set.
export function providerOptions(
  provider: Provider,
  paths: { codexHome: string; claudeTokenFile: string },
): Pick<
  RunnerOptions,
  "model" | "modelSelection" | "codexHome" | "claudeTokenFile"
> {
  if (provider === "codex")
    return {
      model: CODEX_MODEL,
      modelSelection: { provider, model: CODEX_MODEL },
      codexHome: paths.codexHome,
    };
  const selection = allowedModelSelection(DEFAULT_MODELS.review);
  return {
    model: selection.model,
    modelSelection: selection,
    claudeTokenFile: paths.claudeTokenFile,
  };
}

// A Claude Code session sets `CLAUDE_CODE_TMPDIR` for its own children, and the runner reads it as a provider key in
// the host environment. A Claude fixture removes it while any such harness is open, and puts it back with the last.
let claudeHarnesses = 0;
let hostClaudeTmpdir: string | undefined;
export function enterClaudeHarness() {
  if (claudeHarnesses === 0) {
    hostClaudeTmpdir = process.env.CLAUDE_CODE_TMPDIR;
    delete process.env.CLAUDE_CODE_TMPDIR;
  }
  claudeHarnesses += 1;
}
export function leaveClaudeHarness() {
  claudeHarnesses -= 1;
  if (claudeHarnesses > 0) return;
  if (hostClaudeTmpdir === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
  else process.env.CLAUDE_CODE_TMPDIR = hostClaudeTmpdir;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export interface ExecOptions {
  onLine?: (line: string) => void;
}
// Answers a command the fake does not answer itself; `undefined` falls back to a successful empty result.
export type Answer = (
  command: string,
  options: ExecOptions,
) => CommandResult | Promise<CommandResult> | undefined;
// The model turn: what `sandbox.run` returns for Sandcastle's run options.
export type ModelTurn = (options: {
  // Sandcastle's completion signal; the runner passes none.
  completionSignal?: unknown;
  // `factory-<phase>`.
  name: string;
  agent: {
    name: string;
    env?: Record<string, string>;
    // Whether Sandcastle keeps the turn's session files.
    captureSessions?: boolean;
    // The arguments that start the agent's interactive session.
    buildInteractiveArgs?: (options: Record<string, unknown>) => string[];
  };
  // How many iterations Sandcastle runs: the runner asks for one, so a stop is the runner's to handle.
  maxIterations?: number;
  logging: {
    path: string;
    onAgentStreamEvent?: (event: { type: string; line: string }) => void;
  };
  promptArgs: Record<string, string>;
  // The template file Sandcastle renders the first turn's prompt from.
  promptFile: string;
}) => Promise<unknown>;

export interface FakeSandbox {
  // What `git rev-parse HEAD` and `git status --porcelain --untracked-files=all` answer, read at each command.
  head: string;
  status: string;
  // The ref HEAD names; "" is a detached HEAD.
  headRef: string;
  // The provider keys the sandbox environment probe reports as present.
  providerKeys: string[];
  // Every command, in order, and the ones the fake did not answer as the runner's own reads.
  received: string[];
  commands: string[];
  closes: number;
  // The worktree the sandbox operates in. `fakeWorktrees` sets it to the path it gave the worktree; a sandbox opened any
  // other way keeps this placeholder, which is not a directory on disk.
  worktreePath: string;
  exec: (command: string, options?: ExecOptions) => Promise<CommandResult>;
  run: (options: Parameters<ModelTurn>[0]) => Promise<unknown>;
  close: () => Promise<void>;
}

// The standards review session's name (ADR 0020), and the stock reply a fake gives it when a test is not about it.
export const STANDARDS_REVIEW_NAME = "factory-standards-review";
export const STOCK_STANDARDS_TURN = {
  stdout: "Standards: PASS",
  commits: [],
  iterations: [{ sessionId: "standards-session" }],
};

// A sandbox's `run` when a test scripted no model turn for it.
export async function noModelTurnScripted(): Promise<never> {
  throw new Error("no model turn was scripted for this sandbox");
}

const ok = (stdout = ""): CommandResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
});

export function fakeSandbox({
  head,
  answer,
  run,
  onClose,
  scriptedStandards = false,
}: {
  head: string;
  answer?: Answer;
  run?: ModelTurn;
  // Whether `run` also scripts the implement run's standards review session (ADR 0020). Otherwise that session gets a
  // stock reply, so a test about the review session sees only its own turns.
  scriptedStandards?: boolean;
  // Runs on each close; a throw is the close failing.
  onClose?: (closes: number) => void | Promise<void>;
}): FakeSandbox {
  const sandbox: FakeSandbox = {
    head,
    status: "",
    headRef: "",
    providerKeys: [],
    received: [],
    commands: [],
    closes: 0,
    worktreePath: "/fake/worktree",
    async exec(command, options = {}) {
      sandbox.received.push(command);
      if (command === "git rev-parse HEAD") return ok(`${sandbox.head}\n`);
      if (command === "git status --porcelain --untracked-files=all")
        return ok(sandbox.status);
      if (command === "git symbolic-ref --quiet HEAD")
        return ok(`${sandbox.headRef}\n`);
      if (command.startsWith("node -e "))
        return ok(JSON.stringify(sandbox.providerKeys));
      // The check temp root is beneath the runtime mount, so a real sandbox creates it on the host.
      if (/^(?:mkdir -p|chmod 700) '/u.test(command)) {
        execFileSync("sh", ["-c", command]);
        return ok();
      }
      sandbox.commands.push(command);
      const answered = await answer?.(command, options);
      if (answered) return answered;
      // The agent preflight's heredoc probe reads its file back.
      return ok(command.includes(" zsh -c ") ? "factory-heredoc-probe\n" : "");
    },
    async run(options) {
      if (options.name === STANDARDS_REVIEW_NAME && !scriptedStandards)
        return STOCK_STANDARDS_TURN;
      if (!run) return await noModelTurnScripted();
      return await run(options);
    },
    async close() {
      sandbox.closes += 1;
      await onClose?.(sandbox.closes);
    },
  };
  return sandbox;
}

export interface WorktreeCall {
  cwd: string | undefined;
  branch: string;
  baseBranch: string | undefined;
}
export interface OpenedSandbox {
  worktree: number;
  options: unknown;
  sandbox: FakeSandbox;
}

// A worktree factory for `createWorktreeImpl`. Each `createSandbox` gets `sandboxFor(worktree, sequence)`: the index of
// its worktree (0 is the task worktree) and of the sandbox among all opened (0 is the model sandbox). `events` receives
// the order of the calls. `worktreePath` is the task worktree's path, when a test needs one.
export function fakeWorktrees(
  sandboxFor: (worktree: number, sequence: number) => FakeSandbox,
  {
    events = [],
    worktreePath,
  }: { events?: string[]; worktreePath?: string } = {},
) {
  const created: WorktreeCall[] = [];
  const opened: OpenedSandbox[] = [];
  const closed: number[] = [];
  const createWorktreeImpl: CreateWorktreeImpl = async (options) => {
    const strategy = options.branchStrategy;
    created.push({
      cwd: options.cwd,
      branch: "branch" in strategy ? strategy.branch : "",
      baseBranch: "baseBranch" in strategy ? strategy.baseBranch : undefined,
    });
    const index = created.length - 1;
    events.push(`createWorktree ${index}`);
    // What the runner gets when a worktree has no path of its own: the `cwd` it asked for, as `task-sandboxes.ts` reads
    // `worktreePath ?? cwd`. `""` stands in only when a test passes no `cwd` either.
    const path = (index === 0 && worktreePath) || options.cwd || "";
    return {
      worktreePath: path,
      createSandbox: async ({ sandbox: provided }: { sandbox: unknown }) => {
        const sandbox = sandboxFor(index, opened.length);
        if (path) sandbox.worktreePath = path;
        opened.push({ worktree: index, options: provided, sandbox });
        events.push(`createSandbox ${index}`);
        return sandbox;
      },
      close: async () => {
        closed.push(index);
      },
    };
  };
  return { created, opened, closed, events, createWorktreeImpl };
}

// The host's own git, as the fixtures use it: the runner's default resolves the Command Line Tools git.
export const hostGit = () =>
  execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

// seatbelt() refuses to construct off macOS; the fake provider returns the options the sandbox was opened with.
export const fakeProvider = (options: unknown) => ({
  provider: "fixture-seatbelt",
  options,
});

export interface RunnerRoot {
  root: string;
  source: string;
  codexHome: string;
  claudeTokenFile: string;
  head: string;
  diagnostics: string;
  cleanup: () => Promise<void>;
}

// A scratch source repository with one commit and a task-owned, owner-only Codex home, under one temporary root.
export async function runnerRoot(): Promise<RunnerRoot> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-runner-")));
  const source = createScratchRepo(join(root, "source"));
  runHostGit(source, "commit", "--allow-empty", "-q", "-m", "seed");
  const head = runHostGit(source, "rev-parse", "HEAD");
  const codexHome = join(root, "codex-home");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const claudeTokenFile = join(root, "claude-token");
  await writeFile(claudeTokenFile, "not-a-real-token", { mode: 0o600 });
  enterClaudeHarness();
  let held = true;
  return {
    root,
    source,
    codexHome,
    claudeTokenFile,
    head,
    diagnostics: join(root, "diagnostics"),
    cleanup: async () => {
      if (held) leaveClaudeHarness();
      held = false;
      await rm(root, { recursive: true, force: true });
    },
  };
}

export const TASK_ID = "runner-test";

// Constructor options for a runner over `root`, opening its sandboxes through `createWorktreeImpl`.
export function runnerOptions(
  root: RunnerRoot,
  createWorktreeImpl: CreateWorktreeImpl,
  {
    provider = "claude",
    ...extra
  }: Partial<RunnerOptions> & {
    provider?: Provider;
  } = {},
): RunnerOptions {
  return {
    task: { id: TASK_ID, request: "Do the task.", input: { head: root.head } },
    repositoryPath: root.source,
    branch: "factory/runner-test",
    ...providerOptions(provider, root),
    checks: ["true"],
    diagnosticsDirectory: root.diagnostics,
    cacheDirectory: join(root.root, "cache"),
    runtimeDirectory: join(root.root, "runtime"),
    createWorktreeImpl,
    resolveGitTool: hostGit,
    sandboxProvider: fakeProvider,
    ...extra,
  };
}

// A phase context with what every phase reads; `extra` adds the rest.
export function phaseContext<Extra extends object>(
  head: string,
  extra: Extra & Partial<PhaseContext>,
): PhaseContext & Extra {
  return {
    head,
    currentHead: head,
    observation: undefined,
    recordSourceGitNotes: () => {},
    ...extra,
  };
}

// Every file and directory (with a trailing `/`) under `directory`, sorted, with the coordinator's pid as `PID`.
export async function diagnosticNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .map((entry) => {
      const name = relative(directory, join(entry.parentPath, entry.name));
      return entry.isDirectory() ? `${name}/` : name;
    })
    .map((name) => name.replaceAll(`-pid-${process.pid}-`, "-pid-PID-"))
    .toSorted();
}

// A value read from JSON, as an object; anything else fails the test.
export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`expected a JSON object, got ${JSON.stringify(value)}`);
  return Object.fromEntries(Object.entries(value));
}

// A JSON diagnostic file, read as an object.
export async function readJsonRecord(path: string) {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  return asRecord(parsed);
}

// A model turn's stdout that carries one result block.
export const resultBlock = (result: Record<string, unknown>) =>
  `<factory-result>${JSON.stringify(result)}</factory-result>`;
