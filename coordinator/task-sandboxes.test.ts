import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes } from "./task-sandboxes.ts";
import { recorder } from "./task-sandboxes-fixtures.ts";

test("one worktree backs a model sandbox opened up front; a checks sandbox is opened only when checks run", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  assert.deepEqual(events, [
    `worktree ${JSON.stringify({
      cwd: "/repo",
      branchStrategy: {
        type: "branch",
        branch: "factory/t",
        baseBranch: "abc",
      },
    })}`,
    "sandbox model",
  ]);
  assert.equal(sandboxes.model.name, "model");

  const seen = await sandboxes.withChecks(async (checks) => {
    events.push("use");
    return checks.name;
  });
  assert.equal(seen, "checks");
  assert.deepEqual(events.slice(2), ["sandbox checks", "use", "close checks"]);
});

test("the worktree is prepared on the host after it exists and before any sandbox opens or setup runs", async () => {
  const { events, request, worktree } = recorder();
  worktree.worktreePath = "/repo/.sandcastle/worktrees/factory-t";
  await openTaskSandboxes({
    ...request,
    prepareWorktree: async (worktreePath) => {
      events.push(`prepare ${worktreePath}`);
    },
    setupCommands: ["npm ci"],
    setupTimeoutMs: 300_000,
  });
  assert.deepEqual(events.slice(1), [
    "prepare /repo/.sandcastle/worktrees/factory-t",
    "sandbox model",
    "exec model npm ci",
  ]);
  assert.ok(events[0]!.startsWith("worktree "), "the worktree exists first");
});

test("a failing worktree preparation closes the worktree and opens no sandbox", async () => {
  const { events, request, worktree } = recorder();
  worktree.worktreePath = "/repo/.sandcastle/worktrees/factory-t";
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      prepareWorktree: async () => {
        throw new Error("cannot prepare");
      },
    }),
    /cannot prepare/,
  );
  assert.deepEqual(events.slice(1), ["close worktree"]);
});

test("close ends a checks sandbox still in use, the model sandbox and then the worktree, and use's own cleanup does not close it twice", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  events.length = 0;
  await sandboxes.withChecks(async () => {
    await sandboxes.close();
  });
  assert.deepEqual(events, [
    "sandbox checks",
    "close checks",
    "close model",
    "close worktree",
  ]);
});

test("close with discard removes a task worktree that is not preserved, and never one that is preserved", async () => {
  const discarded: unknown[] = [];
  const discardWorktree = async (target: unknown) => discarded.push(target);

  const plain = recorder();
  const removable = await openTaskSandboxes({
    ...plain.request,
    discardWorktree,
  });
  await removable.close({ discard: true });
  assert.ok(plain.events.includes("close worktree"));
  assert.equal(discarded.length, 1);

  discarded.length = 0;
  const kept = recorder();
  const preserved = await openTaskSandboxes({
    ...kept.request,
    discardWorktree,
    preserveWorktree: true,
  });
  await preserved.close({ discard: true });
  // A preserved worktree (a run repository's retained work) survives a discarding close.
  assert.ok(!kept.events.includes("close worktree"));
  assert.deepEqual(discarded, []);
});

test("failed sandbox cleanup retains the worktree and remains failed on repeated close", async () => {
  const { events, request, worktree } = recorder();
  const create = worktree.createSandbox;
  worktree.createSandbox = async (options) => {
    const sandbox = await create(options);
    sandbox.close = async () => {
      throw new Error("model close failed");
    };
    return sandbox;
  };
  const sandboxes = await openTaskSandboxes(request);
  await assert.rejects(sandboxes.close(), /model close failed/);
  assert.ok(!events.includes("close worktree"));
  await assert.rejects(sandboxes.close(), /model close failed/);
  assert.ok(!events.includes("sandbox checks"));
});

test("setup cleanup failure is reported even before the sandbox handle is returned", async () => {
  const { request, worktree, events } = recorder({
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "setup failed" }),
  });
  const create = worktree.createSandbox;
  worktree.createSandbox = async (options) => {
    const sandbox = await create(options);
    sandbox.close = async () => {
      throw new Error("close failed");
    };
    return sandbox;
  };
  let cleanupFailure: unknown;
  await assert.rejects(
    openTaskSandboxes({
      ...request,
      setupCommands: ["setup"],
      setupTimeoutMs: 1000,
      onCleanupFailure: (error) => {
        cleanupFailure = error;
      },
    }),
    /close failed/,
  );
  assert.match((cleanupFailure as Error).message, /close failed/);
  assert.ok(!events.includes("close worktree"));
});

test("a model sandbox that fails to start does not leave the worktree behind", async () => {
  const { events, request, worktree } = recorder();
  worktree.createSandbox = async () => {
    throw new Error("Seatbelt denied");
  };
  await assert.rejects(openTaskSandboxes(request), /Seatbelt denied/);
  assert.ok(events.includes("close worktree"));
});

test("a worktree with no path of its own is recorded as having none, and the host has nothing to prepare", async () => {
  const { events, request, worktree } = recorder();
  worktree.worktreePath = undefined;
  const recorded: Array<string | undefined> = [];
  await openTaskSandboxes({
    ...request,
    recordTaskWorkspace: (worktreePath) => recorded.push(worktreePath),
    prepareWorktree: async (worktreePath) => {
      events.push(`prepare ${worktreePath}`);
    },
  });
  assert.deepEqual(recorded, [undefined]);
  assert.ok(!events.some((event) => event.startsWith("prepare")));
});
