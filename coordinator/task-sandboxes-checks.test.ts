import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes } from "./task-sandboxes.ts";
import { recorder } from "./task-sandboxes-fixtures.ts";

interface SetupFailureError extends Error {
  setupFailure: { command: string; exitCode: number };
}

test("each checks attempt opens a new checks sandbox and runs the setup in it again, so setup sees the current head", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("attempt 1"));
  await sandboxes.withChecks(async () => events.push("attempt 2"));
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "attempt 1",
    "close checks",
    "sandbox checks",
    "exec checks npm ci",
    "attempt 2",
    "close checks",
  ]);
});

test("the baseline checks sandbox runs the setup commands before it is used", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => {},
    setupCommands: ["npm ci", "npm run build"],
    setupTimeoutMs: 300_000,
  });
  events.length = 0;
  await sandboxes.withBaselineChecks("def", async () => events.push("use"));
  assert.deepEqual(events.slice(1), [
    "sandbox checks",
    "exec checks npm ci",
    "exec checks npm run build",
    "use",
    "close checks",
    "close worktree",
  ]);
});

test("a checks setup failure closes that sandbox, names the command, skips use, and leaves nothing cached for the next attempt", async () => {
  let failing = false;
  const { events, request } = recorder({
    exec: async () =>
      failing
        ? { exitCode: 3, stdout: "", stderr: "lockfile out of date" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  await sandboxes.withChecks(async () => {});
  failing = true;
  events.length = 0;
  await assert.rejects(
    sandboxes.withChecks(async () => events.push("use")),
    (error: SetupFailureError) => {
      assert.match(error.message, /checks sandbox/);
      assert.deepEqual(error.setupFailure, {
        command: "npm ci",
        exitCode: 3,
        timedOut: false,
        output: "lockfile out of date",
      });
      return true;
    },
  );
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "close checks",
  ]);
  failing = false;
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("use"));
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "use",
    "close checks",
  ]);
});

test("a baseline setup failure closes the sandbox, worktree and branch, skips use, and names the command", async () => {
  let failing = false;
  const { events, request } = recorder({
    exec: async () =>
      failing
        ? { exitCode: 4, stdout: "", stderr: "no network" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => events.push("discard"),
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  failing = true;
  events.length = 0;
  await assert.rejects(
    sandboxes.withBaselineChecks("def", async () => events.push("use")),
    (error: SetupFailureError) => {
      assert.equal(error.setupFailure.command, "npm ci");
      assert.equal(error.setupFailure.exitCode, 4);
      return true;
    },
  );
  assert.deepEqual(events.slice(-3), [
    "close checks",
    "close worktree",
    "discard",
  ]);
  assert.ok(!events.includes("use"));
});

test("a baseline checks sandbox is a throwaway worktree at the commit, closed and discarded after use, leaving the task worktree alone", async () => {
  const { events, request } = recorder();
  const discarded: { worktreePath?: string; branch: string }[] = [];
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async (discard) => {
      events.push("discard");
      discarded.push(discard);
    },
  });
  events.length = 0;

  const seen = await sandboxes.withBaselineChecks("def", async (sandbox) => {
    events.push("use");
    return sandbox.name;
  });

  assert.equal(seen, "checks");
  assert.deepEqual(events, [
    `worktree ${JSON.stringify({
      cwd: "/repo",
      branchStrategy: {
        type: "branch",
        branch: "factory/t-baseline",
        baseBranch: "def",
      },
    })}`,
    "sandbox checks",
    "use",
    "close checks",
    "close worktree",
    "discard",
  ]);
  assert.deepEqual(discarded, [
    { worktreePath: undefined, branch: "factory/t-baseline" },
  ]);
});

test("a baseline checks sandbox is still discarded when its use throws", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes({
    ...request,
    discardWorktree: async () => events.push("discard"),
  });
  events.length = 0;
  await assert.rejects(
    sandboxes.withBaselineChecks("def", async () => {
      throw new Error("checks blew up");
    }),
    /checks blew up/,
  );
  assert.deepEqual(events.slice(-3), [
    "close checks",
    "close worktree",
    "discard",
  ]);
});

test("a checks sandbox is still closed when its use throws, and the next attempt opens a fresh one", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  events.length = 0;
  await assert.rejects(
    sandboxes.withChecks(async () => {
      throw new Error("checks blew up");
    }),
    /checks blew up/,
  );
  assert.deepEqual(events, ["sandbox checks", "close checks"]);
  events.length = 0;
  await sandboxes.withChecks(async () => events.push("use"));
  assert.deepEqual(events, ["sandbox checks", "use", "close checks"]);
});

test("a run aborted during the checks sandbox's setup closes that sandbox and never runs use", async () => {
  let hang = false;
  const { events, request } = recorder({
    exec: () =>
      hang
        ? new Promise(() => {})
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
  });
  const controller = new AbortController();
  const sandboxes = await openTaskSandboxes({
    ...request,
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
    signal: controller.signal,
  });
  hang = true;
  events.length = 0;
  const checking = sandboxes.withChecks(async () => events.push("use"));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("Received SIGINT"));
  await assert.rejects(checking, /Received SIGINT/);
  assert.deepEqual(events, [
    "sandbox checks",
    "exec checks npm ci",
    "close checks",
  ]);
});
