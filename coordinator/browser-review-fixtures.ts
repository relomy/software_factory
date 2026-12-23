// A Sandcastle runner built the way the CLI builds it, with fake sandboxes that record what each was opened with and
// which one ran the agent. Not a test file.
import { execFileSync } from "node:child_process";
import { mkdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { sandcastleRunner } from "./browser-review-runner.ts";
import type { BrowserTools } from "./browser-tools.ts";
import {
  providerOptions,
  STANDARDS_REVIEW_NAME,
  STOCK_STANDARDS_TURN,
} from "./sandcastle-runner-fakes.ts";
import type { Provider } from "./sandcastle-runner-fakes.ts";
import { gitChildEnv } from "./git-env.ts";
import { hostGit } from "./host-git.ts";
import { nativeFixture } from "./sandcastle-runner-native-fixtures.ts";

export const DASHBOARD_ORIGIN = "https://github.com/relomy/dk_dashboard.git";

export interface FactoryResult {
  result: string;
  summary?: string;
  questions?: string[];
  // An exploration's fields.
  [field: string]: unknown;
}

// What a test adds to a phase's context.
interface ContextExtra {
  signal?: AbortSignal;
  findings?: string[];
}

export const factoryResult = (result: FactoryResult) =>
  `<factory-result>${JSON.stringify(result)}</factory-result>`;

export interface SandboxOptions {
  env: Record<string, string>;
  mounts: { hostPath: string; sandboxPath: string; readonly?: boolean }[];
  machServices?: { register?: string[]; lookup?: string[] };
}

export interface AgentRun {
  name: string;
  promptArgs: Record<string, string>;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FakeSandbox {
  options: SandboxOptions;
  commands: string[];
  runs: AgentRun[];
  // The standards review's session, which runs before the review's turns (ADR 0020).
  standardsRuns: AgentRun[];
  closed: boolean;
  // The host PATH when it was opened: Seatbelt takes the sandbox's toolchain PATH from it.
  hostPath: string | undefined;
}

export interface Script {
  // The `npm ci` setup command in the sandbox opened at this position; succeeds unless a test says otherwise.
  setup?: (position: number) => ExecResult;
  // The browser startup probe; ready unless a test says otherwise.
  startup?: () => Promise<ExecResult>;
  // The listing of the change's paths; empty unless a test says otherwise.
  diff?: () => ExecResult;
  // The setup command run in the diff base's worktree; succeeds unless a test says otherwise.
  baseSetup?: () => ExecResult;
  // The diff base's server start, which prints one JSON line; ready unless a test says otherwise.
  baseServer?: (command: string) => ExecResult | Promise<ExecResult>;
  // The sandbox checkout's HEAD, asked for each time; the fixture's head unless a test says otherwise.
  head?: () => string | undefined;
  // The agent turn; a completed review unless a test says otherwise. `closed` settles when its sandbox is closed.
  agent?: (run: AgentRun, closed: Promise<void>) => Promise<unknown>;
  // The findings the list turn gives; none unless a test says otherwise.
  findings?: unknown[];
  // The turns after the list turn (the fix, the retake): the reply to a prompt, or nothing for the default "Done.".
  turn?: (prompt: string) => Promise<string | undefined>;
  // A command run in the sandbox that a test answers itself, ahead of the fixture's own answers.
  command?: (command: string) => ExecResult | undefined;
}

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

export interface Setup {
  // The provider the run is: Claude, the factory's default, unless a test names Codex.
  provider?: Provider;
  origin?: string;
  locateTools?: () => BrowserTools;
  // Whether the installed Sandcastle takes the grant; the fake sandboxes need no patch.
  supportsGrant?: () => boolean;
  // Leave the grant check to the installed Sandcastle instead of the fixture's answer.
  installedSandcastle?: boolean;
  startupTimeoutMs?: number;
  baseServerDeadlineMs?: number;
  // The target repository's resolved Playwright version, after its Chromium is installed; none unless a test says so.
  repositoryPlaywright?: (
    tools: unknown,
    task: { worktreePath?: string; signal?: AbortSignal },
  ) => Promise<{ version?: string; lockfile?: string } | undefined>;
  // Where the task worktree is on the host; the source repository's path unless a test says so.
  taskWorktreePath?: string;
  setupCommands?: string[];
  // Runs as each worktree is created, with the branch asked for; a path it returns is where that worktree is.
  createdWorktree?: (branch: string) => string | undefined;
  // What else the CLI tells the runner about the run.
  runKind?: { exploration?: boolean; checksOnly?: boolean };
  script?: Script;
}

// What Playwright reported for Chromium under Seatbelt without the rule (spike, 2026-11-28; paths shortened).
const LAUNCH = `<launching> /tools/chrome-headless-shell ${"--disable-field-trial-config ".repeat(60)}`;
const DENIED =
  "[pid=13112][err] [1128/183838.459727:FATAL:base/apple/mach_port_rendezvous_mac.cc:159] Check failed: kr == KERN_SUCCESS. bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer.13112: Permission denied (1100)";
export const CHROMIUM_OUTPUT = `browserType.launch: Target page, context or browser has been closed
Browser logs:

${LAUNCH}
<launched> pid=13112
${DENIED}
Call log:
  - ${LAUNCH}
  - <launched> pid=13112
  - ${DENIED}
  - [pid=13112] <process did exit: exitCode=null, signal=SIGTRAP>
`;
export const PRIMARY = `browserType.launch: Target page, context or browser has been closed\n${DENIED}`;

export const failedStartup = async () => ({
  exitCode: 1,
  stdout: "",
  stderr: CHROMIUM_OUTPUT,
});
export const FIXTURE_TOOLS = {
  version: "1.65.1",
  directory: "/host/browser-tools/playwright-1.65.1",
  browsersPath: "/host/browser-tools/playwright-1.65.1/browsers",
  playwrightModule:
    "/host/browser-tools/playwright-1.65.1/node_modules/playwright/index.mjs",
};

export async function withBrowserRunner(
  setup: Setup,
  body: (harness: Awaited<ReturnType<typeof openHarness>>) => Promise<void>,
) {
  const harness = await openHarness(setup);
  try {
    await body(harness);
  } finally {
    await harness.runner.close();
    await rm(harness.root, { recursive: true, force: true });
  }
}

// The browser validation text, which ends the review's check prompt.
export const guidanceOf = (prompt: string) =>
  prompt.includes("## Browser validation")
    ? prompt.slice(prompt.indexOf("## Browser validation"))
    : "";

interface FakeTurn {
  stdout?: string;
  resume?: (prompt: string) => Promise<FakeTurn>;
  [field: string]: unknown;
}

// What follows the check turn: the findings, none; any other turn is the script's own.
const afterCheck = (turn: FakeTurn, script: Script): FakeTurn => ({
  ...turn,
  resume: async (prompt) =>
    /^List what you found above/u.test(prompt)
      ? afterCheck(
          {
            stdout: factoryResult({
              result: "reviewed",
              findings: script.findings ?? [],
            }),
            commits: [],
            iterations: [],
          },
          script,
        )
      : afterCheck(
          (await turn.resume?.(prompt)) ?? {
            stdout: (await script.turn?.(prompt)) ?? "Done.",
            commits: [],
            iterations: [],
          },
          script,
        ),
});

async function openHarness({
  provider = "claude",
  origin = DASHBOARD_ORIGIN,
  locateTools = () => FIXTURE_TOOLS,
  supportsGrant: grantCheck,
  installedSandcastle = false,
  startupTimeoutMs,
  baseServerDeadlineMs,
  repositoryPlaywright = async () => undefined,
  taskWorktreePath,
  setupCommands,
  createdWorktree,
  runKind,
  script = {},
}: Setup) {
  const supportsGrant = installedSandcastle
    ? undefined
    : (grantCheck ?? (() => true));
  const fixture = await nativeFixture();
  const root = await realpath(fixture.root);
  hostGit(fixture.source, "remote", "add", "origin", origin);
  const sandboxes: FakeSandbox[] = [];
  const createSandbox = async ({
    sandbox: sandboxProvider,
  }: {
    sandbox: { options: SandboxOptions };
  }) => {
    const record: FakeSandbox = {
      options: sandboxProvider.options,
      commands: [],
      runs: [],
      standardsRuns: [],
      closed: false,
      hostPath: process.env.PATH,
    };
    const position = sandboxes.push(record) - 1;
    const closed = Promise.withResolvers<void>();
    const assertOpen = () => {
      if (record.closed) throw new Error("fixture sandbox is closed");
    };
    return {
      worktreePath: fixture.source,
      async exec(command: string) {
        assertOpen();
        record.commands.push(command);
        const answered = script.command?.(command);
        if (answered) return answered;
        if (command.includes("FACTORY_BROWSER_READY"))
          return (
            script.startup ?? (async () => ok("FACTORY_BROWSER_READY\n"))
          )();
        if (command === "npm ci") return script.setup?.(position) ?? ok();
        if (/^: factory-base-[\w-]+; cd '.* && npm ci$/u.test(command))
          return script.baseSetup?.() ?? ok();
        if (command.includes("FACTORY_BASE_SERVER"))
          return (
            script.baseServer?.(command) ?? ok('{"ready":true,"pid":4242}\n')
          );
        if (command.startsWith("git diff --name-only"))
          return script.diff?.() ?? ok();
        if (command === "git rev-parse HEAD")
          return ok(`${script.head?.() ?? fixture.head}\n`);
        // The repository has a standards file, so the standards review gets the notices that depend on it.
        if (command.startsWith("git show HEAD:CODING_STANDARDS.md"))
          return ok("# Standards\n");
        if (command.includes("zsh -c")) return ok("factory-heredoc-probe\n");
        if (command.startsWith("node -e")) return ok("[]");
        return ok();
      },
      async run(run: AgentRun) {
        assertOpen();
        if (run.name === STANDARDS_REVIEW_NAME) {
          record.standardsRuns.push(run);
          return STOCK_STANDARDS_TURN;
        }
        record.runs.push(run);
        // The review's turns (ADR 0021): the list of the issue's points, the check, which gets the browser validation
        // at the end of its prompt, then the findings. `script.agent` is the check turn.
        const listed = {
          stdout: "1. The points the issue asks for.",
          commits: [],
          iterations: [],
          resume: async (prompt: string) => {
            const checkRun = {
              ...run,
              promptArgs: {
                ...run.promptArgs,
                browserValidation: guidanceOf(prompt),
              },
            };
            record.runs[record.runs.indexOf(run)] = checkRun;
            return afterCheck(
              {
                stdout: "Checked.",
                commits: [],
                iterations: [],
                ...((await script.agent?.(checkRun, closed.promise)) as
                  | object
                  | undefined),
              },
              script,
            );
          },
        };
        return listed;
      },
      async close() {
        record.closed = true;
        closed.resolve();
      },
    };
  };
  // Git by a path that is not already on PATH, as the Command Line Tools Git is.
  const gitDirectory = join(root, "git-tool");
  await mkdir(gitDirectory);
  const gitTool = join(gitDirectory, "git");
  await symlink(
    execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim(),
    gitTool,
  );
  const stateDirectory = join(root, "state");
  const taskId = "review-7";
  const runner = sandcastleRunner(
    { repositoryPath: fixture.source },
    stateDirectory,
    {
      ...runKind,
      task: {
        id: taskId,
        request: "Review the change",
        input: { head: fixture.head },
      },
      repositoryPath: fixture.source,
      branch: "factory/native-test",
      ...providerOptions(provider, fixture),
      checks: ["true"],
      setup: setupCommands,
      diagnosticsDirectory: join(stateDirectory, "diagnostics", taskId),
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
      createWorktreeImpl: async (options) => ({
        // As a worktree with no path of its own gives the runner: the `cwd` it asked for.
        worktreePath:
          createdWorktree?.(
            (options.branchStrategy as { branch?: string }).branch ?? "",
          ) ??
          taskWorktreePath ??
          options.cwd ??
          fixture.source,
        createSandbox,
        close: async () => {},
      }),
      resolveGitTool: () => gitTool,
      sandboxProvider: (options: SandboxOptions) => ({ options }),
    },
    {
      locateTools,
      supportsGrant,
      startupTimeoutMs,
      baseServerDeadlineMs,
      repositoryPlaywright,
    },
  );
  const evidence: Record<string, unknown>[] = [];
  const context = (extra: ContextExtra = {}) => ({
    currentHead: fixture.head,
    startingCommit: fixture.head,
    captureEvidence: async (item: Record<string, unknown>) => {
      if (item.standardsReview !== true) evidence.push(item);
      return { path: `evidence-${evidence.length}`, absolutePath: "unused" };
    },
    ...extra,
  });
  return {
    root,
    source: fixture.source,
    head: fixture.head,
    runner,
    sandboxes,
    evidence,
    context,
    stateDirectory,
    taskId,
    runtimeDirectory: join(root, "runtime"),
    review: (extra: ContextExtra = {}) =>
      runner.run("review", context(extra)) as Promise<FactoryResult>,
    // The sandbox that ran the agent, by position of opening.
    agentSandboxes: () => sandboxes.filter((sandbox) => sandbox.runs.length),
    granted: () =>
      sandboxes.filter((sandbox) => sandbox.options.machServices !== undefined),
  };
}
