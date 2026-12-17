// The constructor options that let the code building a runner choose its source-git guard and its per-command time
// limit (#638). Their defaults (`openSourceGitGuard`, five minutes) are what the CLI gets.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  resultBlock,
  runnerOptions,
  runnerRoot,
} from "./sandcastle-runner-fakes.ts";

test("the guard opener is called once per runner with the source's git and the task branch, and guards every phase", async () => {
  const root = await runnerRoot();
  try {
    const model = fakeSandbox({
      head: root.head,
      run: async () => ({
        stdout: resultBlock({ result: "question", questions: ["Which?"] }),
        commits: [],
        iterations: [],
      }),
    });
    const opened: Array<{ gitDirectory: string; taskBranch: string }> = [];
    const guarded: string[] = [];
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl, {
        openSourceGitGuard: async ({ git, taskBranch }) => {
          opened.push({
            gitDirectory: git(["rev-parse", "--absolute-git-dir"]),
            taskBranch,
          });
          return {
            readOnlyMounts: [],
            sandboxEnv: {},
            around: async <T>(work: () => Promise<T>) => {
              guarded.push("around");
              return await work();
            },
          };
        },
      }),
    );
    await runner.run("checks", phaseContext(root.head, { checkAttempt: 1 }));
    await runner.run("implementation", phaseContext(root.head, {}));
    await runner.close();
    assert.deepEqual(opened, [
      {
        gitDirectory: join(root.source, ".git"),
        taskBranch: "factory/runner-test",
      },
    ]);
    assert.deepEqual(guarded, ["around", "around"]);
  } finally {
    await root.cleanup();
  }
});
test("a check runs under the command time limit the runner was built with", async () => {
  const root = await runnerRoot();
  try {
    const sandbox = fakeSandbox({
      head: root.head,
      answer: (command) =>
        command.endsWith(" true") ? new Promise<never>(() => {}) : undefined,
    });
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, fakeWorktrees(() => sandbox).createWorktreeImpl, {
        commandTimeoutMs: 5,
      }),
    );
    await assert.rejects(
      runner.run("checks", phaseContext(root.head, { checkAttempt: 1 })),
      /Deterministic check exceeded its 5 ms limit/,
    );
  } finally {
    await root.cleanup();
  }
});

test("a setup command runs under the command time limit the runner was built with", async () => {
  const root = await runnerRoot();
  try {
    const sandbox = fakeSandbox({
      head: root.head,
      answer: (command) =>
        command.includes("npm ci") ? new Promise<never>(() => {}) : undefined,
    });
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, fakeWorktrees(() => sandbox).createWorktreeImpl, {
        setup: ["npm ci"],
        commandTimeoutMs: 5,
      }),
    );
    // The model sandbox runs setup as it opens, so its setup is the first to time out.
    await assert.rejects(
      runner.run("checks", phaseContext(root.head, { checkAttempt: 1 })),
      (error) =>
        /^Error: Setup command timed out in the model sandbox after 5ms: npm ci/.test(
          String(error),
        ),
    );
  } finally {
    await root.cleanup();
  }
});
