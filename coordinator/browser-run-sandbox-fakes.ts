// Fake Sandcastle worktrees and sandboxes over real git worktrees: commands run for real in the worktree, except the
// few that need Seatbelt, a browser or zsh. Not a test file.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExecResult, SandboxOptions } from "./browser-review-fixtures.ts";
import {
  STANDARDS_REVIEW_NAME,
  STOCK_STANDARDS_TURN,
} from "./sandcastle-runner-fakes.ts";
import { gitChildEnv } from "./git-env.ts";
import { hostGit } from "./host-git.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// The id of the one session a fake sandbox's turns run in.
const SESSION = "sess-fake";

export interface AgentTurn {
  stdout: string;
  commits: { sha: string }[];
  // Resumes the same session with a follow-up prompt, as the native run result does.
  resume?: (prompt: string) => Promise<AgentTurn>;
  // The session the turn ran in; the fake sandbox fills it in when a turn has none.
  iterations?: { sessionId: string }[];
}

// `guidance` is the review's `{{browserValidation}}` prompt argument: undefined for the implement run's review, whose first
// prompt has none (its check prompt does).
export type Agent = (
  phase: string,
  guidance: string | undefined,
  worktree: string,
) => Promise<AgentTurn>;

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

// A setup or check command that prints the diff base it sees; a fake sandbox records the line in `diffBaseProbes`.
export const diffBaseProbe = (kind: string) =>
  `printf '${kind} sees FACTORY_DIFF_BASE=%s\\n' "$FACTORY_DIFF_BASE"`;

const head = (worktree: string) => hostGit(worktree, "rev-parse", "HEAD");

export function fakeFileSandbox({
  options,
  worktree,
  agent,
  startup = () => ok("FACTORY_BROWSER_READY\n"),
}: {
  options: SandboxOptions;
  worktree: string;
  agent: Agent;
  startup?: () => ExecResult | Promise<ExecResult>;
}) {
  // The latest turn of the session, which a later `sandbox.run` with `resumeSession` resumes.
  let last: (AgentTurn & { iterations: { sessionId: string }[] }) | undefined;
  const sandbox = {
    options,
    // The commit setup ran on, and the model phases and check commands that ran here, in order.
    setUpAt: undefined as string | undefined,
    ran: [] as string[],
    prompts: [] as Record<string, string>[],
    // What each `<kind> sees FACTORY_DIFF_BASE=<value>` probe command printed here, in order.
    diffBaseProbes: [] as { kind: string; value: string }[],
    closed: false,
    async exec(command: string): Promise<ExecResult> {
      if (command.includes("FACTORY_BROWSER_READY")) return startup();
      if (command.includes("zsh -c")) return ok("factory-heredoc-probe\n");
      if (command.startsWith("node -e")) return ok("[]");
      if (command.includes("dashboard-setup")) sandbox.setUpAt = head(worktree);
      if (command.includes("feature.txt")) sandbox.ran.push("checks");
      // A command sees the env its sandbox was opened with, as under the native provider.
      const result = spawnSync("sh", ["-c", command], {
        cwd: worktree,
        encoding: "utf8",
        env: gitChildEnv({ ...process.env, ...options.env }),
      });
      for (const [, kind = "", value = ""] of result.stdout.matchAll(
        /^(\w+) sees FACTORY_DIFF_BASE=(.*)$/gmu,
      ))
        sandbox.diffBaseProbes.push({ kind, value });
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    async run(run: {
      name: string;
      promptArgs: Record<string, string>;
      prompt?: string;
      resumeSession?: string;
    }) {
      if (run.name === STANDARDS_REVIEW_NAME) return STOCK_STANDARDS_TURN;
      // A pull request review resumes its session through `sandbox.run` with the session id.
      if (run.resumeSession !== undefined) {
        const next = await last!.resume!(run.prompt!);
        last = { iterations: [{ sessionId: SESSION }], ...next };
        return last;
      }
      const phase = run.name.replace("factory-", "");
      sandbox.ran.push(phase);
      sandbox.prompts.push(run.promptArgs);
      const turn = await agent(
        phase,
        run.promptArgs.browserValidation,
        worktree,
      );
      last = { iterations: [{ sessionId: SESSION }], ...turn };
      return last;
    },
    async close() {
      sandbox.closed = true;
    },
  };
  return sandbox;
}

export type FileSandbox = ReturnType<typeof fakeFileSandbox>;

// What the runner asks Sandcastle for: a worktree of the run's repository on a branch, made at `baseBranch` if new.
// As Sandcastle does, it lives in that repository's `.sandcastle/worktrees/` in a folder named for the branch, and a
// later run (a recovery) reuses the one that already holds the branch.
export function fakeWorktrees(
  open: (options: SandboxOptions, worktree: string) => FileSandbox,
) {
  return async ({
    cwd,
    branchStrategy: { branch, baseBranch },
  }: {
    cwd: string;
    branchStrategy: { branch: string; baseBranch: string };
  }) => {
    const worktreePath = join(
      cwd,
      ".sandcastle/worktrees",
      branch.replaceAll("/", "-"),
    );
    const exists =
      spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "-q", branch], {
        env: gitChildEnv(),
      }).status === 0;
    if (!existsSync(worktreePath))
      git(
        cwd,
        "worktree",
        "add",
        ...(exists
          ? [worktreePath, branch]
          : ["-b", branch, worktreePath, baseBranch]),
      );
    return {
      worktreePath,
      close: async () => {},
      createSandbox: async ({ sandbox }: { sandbox: SandboxOptions }) =>
        open(sandbox, worktreePath),
    };
  };
}
