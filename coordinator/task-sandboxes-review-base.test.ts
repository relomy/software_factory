// The diff base beside the head in the review sandbox: a second worktree, mounted into that one sandbox, with the
// setup run in it. Whatever goes wrong with it is a reason, never a failed review.
import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes, type TaskWorktree } from "./task-sandboxes.ts";

type Provider = { scope: string; mounts?: { hostPath: string }[] };

type Options = { mounts?: { hostPath: string; sandboxPath: string }[] };
const passThrough = (options: Options) => options;

async function open({
  createBase = async () => undefined as unknown,
  exec = async () => ({ exitCode: 0, stdout: "", stderr: "" }),
}: {
  createBase?: () => Promise<unknown>;
  exec?: (command: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
} = {}) {
  const events: string[] = [];
  const sandbox = (name: string) => ({
    async close() {
      events.push(`close ${name}`);
    },
    async exec(command: string) {
      events.push(`exec ${name} ${command}`);
      return exec(command);
    },
  });
  const worktreeAt = (path: string, name: string): TaskWorktree<never> =>
    ({
      worktreePath: path,
      async createSandbox({ sandbox: provider }: { sandbox: Provider }) {
        events.push(
          `sandbox ${provider.scope} ${(provider.mounts ?? []).map((mount) => mount.hostPath).join(",")}`,
        );
        return sandbox(provider.scope);
      },
      async close() {
        events.push(`close worktree ${name}`);
      },
    }) as never;
  const sandboxes = await openTaskSandboxes({
    worktree: { cwd: "/repo", branch: "factory/t", baseBranch: "head" },
    sandboxProvider: (options: Provider) => options,
    optionsFor: (scope: string) => ({ scope }) as Provider,
    createWorktree: async ({
      branchStrategy,
    }: {
      branchStrategy: { branch: string; baseBranch?: string };
    }) => {
      events.push(
        `worktree ${branchStrategy.branch} ${branchStrategy.baseBranch}`,
      );
      if (branchStrategy.branch.endsWith("-before")) {
        await createBase();
        return worktreeAt("/wt/base", "base");
      }
      return worktreeAt("/wt/task", "task");
    },
    discardWorktree: ({ branch }: { branch: string }) => {
      events.push(`discard ${branch}`);
    },
    setupCommands: ["npm ci"],
    setupTimeoutMs: 1000,
  } as never);
  return { sandboxes, events };
}

test("the review sandbox gets the base worktree mounted, set up, and removed after", async () => {
  const { sandboxes, events } = await open();
  const seen = await sandboxes.withReviewSandbox(
    passThrough,
    async (_sandbox: unknown, base: unknown) => base,
    { base: { revision: "mergebase" } },
  );
  assert.deepEqual(seen, { path: "/wt/base" });
  assert.ok(events.includes("worktree factory/t-before mergebase"));
  assert.ok(events.includes("sandbox review /wt/base"));
  assert.ok(events.includes("exec review npm ci"));
  assert.ok(events.includes("exec review cd '/wt/base' && npm ci"));
  const close = events.indexOf("close review");
  assert.ok(close > 0 && events.indexOf("close worktree base") > close);
  assert.ok(events.includes("discard factory/t-before"));
});

test("a review that asks for no base opens no second worktree", async () => {
  const { sandboxes, events } = await open();
  const seen = await sandboxes.withReviewSandbox(
    passThrough,
    async (_sandbox: unknown, base: unknown) => base,
  );
  assert.equal(seen, undefined);
  assert.equal(
    events.filter((event) => event.startsWith("worktree")).length,
    1,
  );
});

test("a base that cannot be checked out is a reason, and the sandbox still opens", async () => {
  const { sandboxes, events } = await open({
    createBase: async () => {
      throw new Error("fatal: invalid reference");
    },
  });
  const seen = await sandboxes.withReviewSandbox(
    passThrough,
    async (_sandbox: unknown, base: unknown) => base,
    { base: { revision: "gone" } },
  );
  assert.deepEqual(seen, {
    reason: "its checkout failed: fatal: invalid reference",
  });
  assert.ok(events.includes("sandbox review "));
});

test("a base whose dependencies do not install is a reason, and the head's own setup is unaffected", async () => {
  const { sandboxes, events } = await open({
    exec: async (command) =>
      command.startsWith("cd '/wt/base'")
        ? { exitCode: 1, stdout: "", stderr: "npm ERR! no lockfile" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const seen = await sandboxes.withReviewSandbox(
    passThrough,
    async (_sandbox: unknown, base: unknown) => base,
    { base: { revision: "mergebase" } },
  );
  assert.deepEqual(seen, {
    reason: "its dependencies did not install: npm ERR! no lockfile",
  });
  assert.ok(events.includes("close worktree base"));
});
