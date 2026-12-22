// The diff base of an `update-branch` run (docs/coordinator/target-repos.md, "The diff base"): every sandbox the run
// opens, for the checks on the merge commit and for the conflict phase, sees `FACTORY_DIFF_BASE` as the tip of the
// base that was merged in. Through the real command (`runUpdateBranchCommand`), real git and the real
// `SandcastlePhaseRunner` with its real `nativeSandboxOptions`. Faked: GitHub's writers, and the Seatbelt sandbox: the
// fake runs each command with `sh` in the worktree the runner asked git for, with exactly the env the options built.
// `makePhaseRunner`'s own mapping of `diffBase` is the one Review and Implement use (`cli.ts`).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { gitChildEnv } from "./git-env.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  enterClaudeHarness,
  hostGit,
  leaveClaudeHarness,
  noModelTurnScripted,
} from "./sandcastle-runner-fakes.ts";
import { runUpdateBranchCommand } from "./update-branch-command.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

interface Execution {
  command: string;
  exitCode: number;
  stdout: string;
}

// What the factory opens for a phase: the real runner over the checkout, whose worktrees are real `git worktree`s of it
// and whose sandboxes run commands for real with the env the runner's own options gave them.
type RunnerOptions = ConstructorParameters<typeof SandcastlePhaseRunner>[0];
interface FactoryOptions {
  repositoryPath?: string;
  branch?: string;
  model?: string;
  modelSelection?: unknown;
  claudeTokenFile?: string;
}
interface FixtureProvider {
  provider: string;
  options: { env: Record<string, string> };
}
type PhaseRunnerFactory = (
  options: FactoryOptions,
  task: { id: string; request: string; input: { head: string } },
  state: string,
  checks: string[],
  setup: unknown[],
  correlation: { checksOnly?: boolean; diffBase?: string },
) => Promise<SandcastlePhaseRunner>;

function realRunners(
  root: string,
  executions: Execution[],
): PhaseRunnerFactory {
  return async (
    options: FactoryOptions,
    task: { id: string; request: string; input: { head: string } },
    _state: string,
    checks: string[],
    setup: unknown[],
    correlation,
  ) => {
    const source = options.repositoryPath!;
    let sequence = 0;
    const runner = new SandcastlePhaseRunner({
      task,
      diffBase: correlation.diffBase,
      repositoryPath: source,
      branch: options.branch,
      model: options.model,
      modelSelection: options.modelSelection as RunnerOptions["modelSelection"],
      checksOnly: correlation.checksOnly,
      claudeTokenFile: options.claudeTokenFile,
      checks,
      setup,
      diagnosticsDirectory: join(root, "diagnostics", task.id),
      cacheDirectory: join(root, "cache", task.id),
      runtimeDirectory: join(root, "runtime", task.id),
      createWorktreeImpl: async ({ cwd, branchStrategy }) => {
        const path = join(root, "worktrees", `${task.id}-${sequence++}`);
        mkdirSync(join(root, "worktrees"), { recursive: true });
        const branch =
          "branch" in branchStrategy
            ? branchStrategy.branch
            : `scratch-${sequence}`;
        const base =
          "baseBranch" in branchStrategy ? branchStrategy.baseBranch : "HEAD";
        // As Sandcastle does: a branch the runner already made is checked out, a new one starts at its base.
        const exists = spawnSync(
          "git",
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          { cwd: cwd ?? source },
        );
        if (exists.status === 0)
          git(cwd ?? source, "worktree", "add", path, branch);
        else
          git(
            cwd ?? source,
            "worktree",
            "add",
            "-b",
            branch,
            path,
            base ?? "HEAD",
          );
        return {
          worktreePath: path,
          createSandbox: async ({ sandbox }) => ({
            worktreePath: path,
            run: noModelTurnScripted,
            async exec(command: string) {
              const result = spawnSync("sh", ["-c", command], {
                cwd: path,
                encoding: "utf8",
                env: {
                  PATH: process.env.PATH,
                  HOME: process.env.HOME,
                  ...gitChildEnv(),
                  ...(sandbox as FixtureProvider).options.env,
                },
              });
              executions.push({
                command,
                exitCode: result.status ?? 1,
                stdout: result.stdout,
              });
              return {
                exitCode: result.status ?? 1,
                stdout: result.stdout,
                stderr: result.stderr,
              };
            },
            async close() {},
          }),
          close: async () => {},
        };
      },
      resolveGitTool: hostGit,
      sandboxProvider: ((sandboxOptions: unknown) => ({
        provider: "fixture-seatbelt",
        options: sandboxOptions,
      })) as never,
    });
    return runner;
  };
}

async function withRun(
  body: (run: {
    context: ReturnType<typeof scenario>;
    root: string;
    executions: Execution[];
    command: (extra?: string[]) => Promise<number>;
  }) => Promise<void>,
  prepare: (context: ReturnType<typeof scenario>) => string,
  runners: (
    root: string,
    executions: Execution[],
  ) => ReturnType<typeof realRunners> = realRunners,
) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-diff-base-"));
  const home = process.env.HOME;
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "home"), { recursive: true });
  enterClaudeHarness();
  try {
    const context = scenario(root);
    prepare(context);
    context.clone();
    const executions: Execution[] = [];
    const labels = new Set<string>();
    const { tracker } = context.dependencies();
    const labelTracker = {
      ...tracker,
      lockConversation: () => Promise.resolve("locked" as const),
      readIssueLabels: () => Promise.resolve([...labels]),
      addIssueLabel: ({ label }: { label: string }) => {
        labels.add(label);
        return Promise.resolve({});
      },
      removeIssueLabel: ({ label }: { label: string }) => {
        labels.delete(label);
        return Promise.resolve({});
      },
    };
    const identity = { mode: "gh-fallback" as const, login: "operator" };
    const tokenFile = join(root, "claude-token");
    writeFileSync(tokenFile, "not-a-real-token", { mode: 0o600 });
    await body({
      context,
      root,
      executions,
      command: (extra = []) =>
        runUpdateBranchCommand(
          [
            "--pr",
            "7",
            "--repo",
            context.checkout,
            "--runner",
            "sandcastle",
            "--claude-token-file",
            tokenFile,
            ...extra,
          ],
          {
            session: { mode: "gh-fallback", secrets: () => [] } as never,
            createWriters: () =>
              Promise.resolve({ tracker: labelTracker, identity }) as never,
            createActivityTracker: (() => ({
              tracker: labelTracker,
              identity,
            })) as never,
            writeRunRecord: () => Promise.resolve(),
            createPhaseRunner: runners(root, executions) as never,
          },
        ),
    });
  } finally {
    leaveClaudeHarness();
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  }
}

// The target's setup and checks, as a served repository writes them: both require the variable, and the check measures
// the pull request's own change from it with real git.
const FACTORY_JSON = JSON.stringify({
  setup: ['test -n "${FACTORY_DIFF_BASE:?}"'],
  checks: [
    'base=${FACTORY_DIFF_BASE:?} && git diff --quiet "$base"...HEAD -- b.txt && ! git diff --quiet "$base"...HEAD -- a.txt && git merge-base "$base" HEAD && echo "$base"',
  ],
});

test("the checks on the merge commit, and their setup, see the base tip that was merged in as FACTORY_DIFF_BASE", async () => {
  let baseTip = "";
  await withRun(
    async ({ executions, command }) => {
      assert.equal(await command(), 0);
      const check = executions.filter((entry) =>
        entry.command.includes("git diff --quiet"),
      );
      assert.equal(check.length, 1);
      assert.equal(check[0]!.exitCode, 0, "the check passed");
      // `git merge-base` and the echoed variable: the base tip, which is reachable and is the merge-base of the merge
      // commit and the base, as a Review of the updated pull request measures its diff from.
      assert.deepEqual(check[0]!.stdout.trim().split("\n"), [baseTip, baseTip]);
      const setup = executions.find((entry) =>
        entry.command.includes("test -n"),
      );
      assert.equal(setup?.exitCode, 0, "the setup command saw the variable");
    },
    (context) => {
      context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
      baseTip = context.onBase({
        "b.txt": "base\n",
        ".factory.json": FACTORY_JSON,
      });
      return baseTip;
    },
  );
});

test("the conflict phase's sandbox sees the base tip as FACTORY_DIFF_BASE, reachable from its snapshot checkout", async () => {
  let baseTip = "";
  const probes: Execution[] = [];
  await withRun(
    async ({ command }) => {
      assert.equal(await command(), 3);
      assert.equal(probes.length, 1);
      const [probe] = probes as [Execution];
      assert.equal(probe.exitCode, 0);
      const [seen, snapshot, mergeBase] = probe.stdout.trim().split("\n");
      assert.equal(seen, baseTip);
      assert.match(snapshot!, /^[a-f0-9]{40}$/u);
      assert.notEqual(snapshot, baseTip, "the worktree is at the snapshot");
      // The snapshot has the base tip as a parent, so the base tip is its merge-base.
      assert.equal(mergeBase, baseTip);
    },
    (context) => {
      context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
      baseTip = context.onBase({
        "a.txt": seedWith(3, "base line"),
        ".factory.json": FACTORY_JSON,
      });
      return baseTip;
    },
    (root, executions) => {
      const real = realRunners(root, executions);
      // The phase's runner is the real one; its model turn is replaced by a command run in its real sandbox.
      return (async (...factory: Parameters<PhaseRunnerFactory>) => {
        const runner = await real(...factory);
        return {
          run: async () => {
            await runner.open();
            const probe = await runner.sandbox!.exec(
              'printf "%s\\n" "${FACTORY_DIFF_BASE:?}" && git rev-parse HEAD && git cat-file -e "$FACTORY_DIFF_BASE^{commit}" && git merge-base "$FACTORY_DIFF_BASE" HEAD',
            );
            probes.push({ command: "probe", ...probe });
            return { result: "needs-human", file: "a.txt", question: "which?" };
          },
          close: () => runner.close(),
        };
      }) as never;
    },
  );
});
