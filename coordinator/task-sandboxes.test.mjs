import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes } from "./task-sandboxes.mjs";

function recorder() {
  const events = [];
  const sandbox = (name) => ({
    name,
    async close() {
      events.push(`close ${name}`);
    },
  });
  const worktree = {
    async createSandbox({ sandbox: provider }) {
      events.push(`sandbox ${provider.scope}`);
      return sandbox(provider.scope);
    },
    async close() {
      events.push("close worktree");
    },
  };
  const request = {
    worktree: { cwd: "/repo", branch: "factory/t", baseBranch: "abc" },
    sandboxProvider: (options) => options,
    optionsFor: (scope) => ({ scope }),
    createWorktree: async (options) => {
      events.push(`worktree ${JSON.stringify(options)}`);
      return worktree;
    },
  };
  return { events, request, worktree };
}

test("one worktree backs a model sandbox opened up front and a checks sandbox opened on first use", async () => {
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

  const checks = await sandboxes.checks();
  assert.equal(checks.name, "checks");
  assert.equal(await sandboxes.checks(), checks);
  assert.equal(events.filter((event) => event === "sandbox checks").length, 1);
});

test("close ends the checks sandbox, the model sandbox and then the worktree", async () => {
  const { events, request } = recorder();
  const sandboxes = await openTaskSandboxes(request);
  await sandboxes.checks();
  events.length = 0;
  await sandboxes.close();
  assert.deepEqual(events, ["close checks", "close model", "close worktree"]);
});

test("close without any checks never opens a checks sandbox, and still closes the worktree when a sandbox fails to close", async () => {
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
  assert.ok(events.includes("close worktree"));
  assert.ok(!events.includes("sandbox checks"));
});

test("a baseline checks sandbox is a throwaway worktree at the commit, closed and discarded after use, leaving the task worktree alone", async () => {
  const { events, request } = recorder();
  const discarded = [];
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
    /checks blew up/
  );
  assert.deepEqual(events.slice(-3), [
    "close checks",
    "close worktree",
    "discard",
  ]);
});

test("a model sandbox that fails to start does not leave the worktree behind", async () => {
  const { events, request, worktree } = recorder();
  worktree.createSandbox = async () => {
    throw new Error("Seatbelt denied");
  };
  await assert.rejects(openTaskSandboxes(request), /Seatbelt denied/);
  assert.ok(events.includes("close worktree"));
});
