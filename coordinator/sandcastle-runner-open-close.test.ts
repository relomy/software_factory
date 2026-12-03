// C3, C4 and C5 (#637): how the runner opens its task workspace, roots itself in a run repository and closes, driven
// through its constructor options, `run` and `close` with fake sandboxes.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { initializeRunRepository } from "./run-repository.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  hostGit,
  phaseContext,
  readJsonRecord,
  resultBlock,
  runnerOptions,
  runnerRoot,
  TASK_ID,
  type RunnerRoot,
} from "./sandcastle-runner-fakes.ts";

const QUESTION = resultBlock({ result: "question", questions: ["Which?"] });
const turn = async () => ({ stdout: QUESTION, commits: [], iterations: [] });
const preflight = (root: RunnerRoot, phase: string) =>
  readJsonRecord(
    join(root.diagnostics, `${TASK_ID}-${phase}-attempt-001-preflight.json`)
  );

test("C3: opening checks the host, then the git tool, the ignore file, the worktree and its hooks, then the sandbox and its reads; the Codex home is used by its real path", async () => {
  const root = await runnerRoot();
  try {
    const link = join(root.root, "codex-link");
    await symlink(root.codexHome, link);
    const worktreePath = join(root.root, "worktree");
    await mkdir(worktreePath);
    const events: string[] = [];
    const model = fakeSandbox({ head: root.head, run: turn });
    const worktrees = fakeWorktrees(() => model, { events, worktreePath });
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, worktrees.createWorktreeImpl, {
        codexHome: link,
        resolveGitTool: () => {
          events.push("resolveGitTool");
          return hostGit();
        },
        sandboxProvider: (options: unknown) => {
          events.push("sandboxProvider");
          return { provider: "fixture-seatbelt", options };
        },
        recordTaskWorkspace: () => events.push("recordTaskWorkspace"),
      })
    );
    await runner.run(
      "implementation",
      phaseContext(root.head, {
        recordSandcastleIgnore: () => events.push("recordSandcastleIgnore"),
        recordSandboxHooks: () => events.push("recordSandboxHooks"),
        readyForFirstTurn: async () => {
          events.push("readyForFirstTurn");
        },
      })
    );
    await runner.close();
    assert.deepEqual(events, [
      "resolveGitTool",
      "recordSandcastleIgnore",
      "createWorktree 0",
      "recordTaskWorkspace",
      "recordSandboxHooks",
      "sandboxProvider",
      "createSandbox 0",
      "readyForFirstTurn",
    ]);
    // The head, clean and environment checks are the first commands, in that order.
    assert.deepEqual(model.received.slice(0, 3), [
      "git rev-parse HEAD",
      "git status --porcelain --untracked-files=all",
      model.received[2],
    ]);
    assert.match(model.received[2] ?? "", /^node -e /);
    assert.partialDeepStrictEqual(worktrees.opened[0]?.options, {
      options: {
        env: { CODEX_HOME: root.codexHome },
        mounts: [{ hostPath: root.codexHome, sandboxPath: root.codexHome }],
      },
    });
    assert.partialDeepStrictEqual(await preflight(root, "implementation"), {
      invocation: { authDirectory: root.codexHome },
    });

    // Host checks come first: a Codex home without its auth file stops the run before the git tool is resolved.
    await rm(join(root.codexHome, "auth.json"));
    events.length = 0;
    const refused = new SandcastlePhaseRunner(
      runnerOptions(root, worktrees.createWorktreeImpl, {
        resolveGitTool: () => {
          events.push("resolveGitTool");
          return hostGit();
        },
      })
    );
    await assert.rejects(refused.run("checks", phaseContext(root.head, {})), {
      code: "ENOENT",
    });
    assert.deepEqual(events, []);
  } finally {
    await root.cleanup();
  }
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function runRepository(root: RunnerRoot, name: string) {
  let metadata: Record<string, unknown> | undefined;
  await initializeRunRepository({
    sourcePath: root.source,
    startingCommit: root.head,
    runId: name,
    taskId: TASK_ID,
    taskRef: "refs/heads/factory/runner-test",
    directory: join(root.root, name),
    git,
    record: (recorded: Record<string, unknown>) => {
      metadata = { ...recorded };
    },
  });
  if (!metadata) throw new Error("the run repository was not recorded");
  return { ...metadata, repositoryPath: join(root.root, name, "repository") };
}

// run-repository-phases.test.mjs already pins that checks, baselines and guards root in the run repository, that an
// open failure keeps it, and that a runner opened without one refuses one. These pin the rest of C4.
test("C4: an adopted run repository roots the worktree and the preflight boundary, and another one is refused with the runner's message", async () => {
  const root = await runnerRoot();
  try {
    const first = await runRepository(root, "run-1");
    const second = await runRepository(root, "run-2");
    const model = fakeSandbox({ head: root.head, run: turn });
    const worktrees = fakeWorktrees(() => model);
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, worktrees.createWorktreeImpl)
    );
    await runner.run(
      "implementation",
      phaseContext(root.head, { runRepository: first })
    );
    assert.equal(worktrees.created[0]?.cwd, first.repositoryPath);
    assert.partialDeepStrictEqual(await preflight(root, "implementation"), {
      invocation: { sourceRepositoryPath: first.repositoryPath },
    });
    // The same repository again is accepted.
    await runner.run(
      "review",
      phaseContext(root.head, { runRepository: first })
    );
    await assert.rejects(
      runner.run("checks", phaseContext(root.head, { runRepository: second })),
      {
        message: `Phase runner is not rooted in run repository ${resolve(second.repositoryPath)}; refusing to continue in another repository`,
      }
    );
    await runner.close();
  } finally {
    await root.cleanup();
  }
});

test("C4: a Claude token inside the adopted run repository or its source is refused before the workspace opens", async () => {
  const root = await runnerRoot();
  try {
    const run = await runRepository(root, "run-1");
    // Owner-only parents, so the token is refused for where it is, not for its parent's mode.
    await chmod(run.repositoryPath, 0o700);
    await chmod(root.source, 0o700);
    for (const tokenFile of [
      join(run.repositoryPath, "token"),
      join(root.source, "token"),
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      await writeFile(tokenFile, "fake-canary", { mode: 0o600 });
      const worktrees = fakeWorktrees(() =>
        assert.fail("the token must be refused before a sandbox opens")
      );
      const runner = new SandcastlePhaseRunner(
        runnerOptions(root, worktrees.createWorktreeImpl, {
          modelSelection: { provider: "claude", model: "sonnet" },
          codexHome: undefined,
          claudeTokenFile: tokenFile,
        })
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      await assert.rejects(
        runner.run(
          "implementation",
          phaseContext(root.head, { runRepository: run })
        ),
        /must be outside repositories/
      );
      assert.deepEqual(worktrees.created, []);
    }
  } finally {
    await root.cleanup();
  }
});

test("C5: a second close returns the first outcome, a cleanup failure is rethrown, and a closed runner never reopens", async () => {
  const root = await runnerRoot();
  try {
    const closeFailure = new Error("checks sandbox close failed");
    const model = fakeSandbox({ head: root.head });
    const checks = fakeSandbox({
      head: root.head,
      onClose: () => {
        throw closeFailure;
      },
    });
    const worktrees = fakeWorktrees((_worktree, sequence) =>
      sequence === 0 ? model : checks
    );
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, worktrees.createWorktreeImpl)
    );
    await assert.rejects(
      runner.run("checks", phaseContext(root.head, { checkAttempt: 1 })),
      closeFailure
    );
    // Both calls settle with the one cached outcome: the model sandbox is closed once, and `discard` changes nothing.
    const outcomes = await Promise.allSettled([
      runner.close(),
      runner.close({ discard: true }),
    ]);
    assert.deepEqual(outcomes, [
      { status: "rejected", reason: closeFailure },
      { status: "rejected", reason: closeFailure },
    ]);
    await assert.rejects(runner.close(), closeFailure);
    assert.equal(model.closes, 1);
    await assert.rejects(
      runner.run("checks", phaseContext(root.head, { checkAttempt: 2 })),
      { message: "Execution cleanup has started; start a new run" }
    );
    assert.equal(worktrees.created.length, 1);

    // A close that succeeds is returned to every later close, and the runner still never reopens.
    const cleanModel = fakeSandbox({ head: root.head });
    const cleanChecks = fakeSandbox({ head: root.head });
    const cleanWorktrees = fakeWorktrees((_worktree, sequence) =>
      sequence === 0 ? cleanModel : cleanChecks
    );
    const closed = new SandcastlePhaseRunner(
      runnerOptions(root, cleanWorktrees.createWorktreeImpl, {
        branch: "factory/clean",
      })
    );
    await closed.run("checks", phaseContext(root.head, { checkAttempt: 1 }));
    await closed.close();
    await closed.close();
    assert.deepEqual([cleanModel.closes, cleanChecks.closes], [1, 1]);
    await assert.rejects(closed.run("checks", phaseContext(root.head, {})), {
      message: "Execution cleanup has started; start a new run",
    });
  } finally {
    await root.cleanup();
  }
});
