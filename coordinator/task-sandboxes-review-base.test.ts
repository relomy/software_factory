// The diff base beside the head in the review sandbox: a second worktree, mounted into that one sandbox, with the
// setup run in it. Whatever goes wrong with it is a reason, never a failed review.
import assert from "node:assert/strict";
import test from "node:test";
import { openTaskSandboxes, type TaskWorktree } from "./task-sandboxes.ts";

type Provider = { scope: string; mounts?: { hostPath: string }[] };

type Options = { mounts?: { hostPath: string; sandboxPath: string }[] };
const passThrough = (options: Options) => options;
const never = () => new Promise<never>(() => {});

async function open({
  createBase = async () => undefined as unknown,
  exec = async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  refuseMount = false,
  stopTagged = async () => {},
  baseCapMs,
  isAtRevision,
  preserveBaselineWorktree,
  setupCommands = ["npm ci"],
  discard,
  lateBaseWaitMs,
}: {
  createBase?: () => Promise<unknown>;
  exec?: (command: string) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  refuseMount?: boolean;
  stopTagged?: (tag: string) => Promise<void>;
  baseCapMs?: number;
  isAtRevision?: (path: string, revision: string) => boolean;
  preserveBaselineWorktree?: boolean;
  setupCommands?: string[];
  discard?: (branch: string, path?: string) => unknown;
  lateBaseWaitMs?: number;
} = {}) {
  const events: string[] = [];
  const cleanupFailures: unknown[] = [];
  const baseNotes: string[] = [];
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
        if (refuseMount && provider.mounts?.length)
          throw new Error("sandbox-exec: mount refused\nsecond line");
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
    discardWorktree: ({
      branch,
      worktreePath,
    }: {
      branch: string;
      worktreePath?: string;
    }) => {
      events.push(`discard ${branch}${worktreePath ? ` ${worktreePath}` : ""}`);
      return discard?.(branch, worktreePath);
    },
    setupCommands,
    setupTimeoutMs: 1000,
    stopTagged: async (tag: string) => {
      events.push("stop processes");
      await stopTagged(tag);
    },
    onCleanupFailure: (error: unknown) => cleanupFailures.push(error),
    recordBaseCleanup: (note: string) => baseNotes.push(note),
    ...(lateBaseWaitMs === undefined ? {} : { lateBaseWaitMs }),
    ...(baseCapMs === undefined ? {} : { baseCapMs }),
    ...(isAtRevision ? { isAtRevision } : {}),
    ...(preserveBaselineWorktree ? { preserveBaselineWorktree } : {}),
  } as never);
  return { sandboxes, events, cleanupFailures, baseNotes };
}

const baseOf = (_sandbox: unknown, base: unknown) => base;

const withBase = (
  sandboxes: Awaited<ReturnType<typeof open>>["sandboxes"],
  extra: { reviewSignal?: AbortSignal; revision?: string } = {},
  use: (sandbox: unknown, base: unknown) => unknown = baseOf,
) =>
  sandboxes.withReviewSandbox(
    passThrough,
    async (sandbox, base) => use(sandbox, base),
    {
      reviewSignal: extra.reviewSignal,
      base: { revision: extra.revision ?? "mergebase" },
    } as never,
  );

test(
  "the review sandbox gets the base worktree mounted, set up, and removed after",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open();
    const seen = (await withBase(sandboxes)) as { path: string; tag: string };
    assert.equal(seen.path, "/wt/base");
    assert.match(seen.tag, /^factory-base-/u);
    assert.ok(events.includes("worktree factory/t-before mergebase"));
    assert.ok(events.includes("sandbox review /wt/base"));
    assert.ok(events.includes("exec review npm ci"));
    assert.ok(
      events.includes(`exec review : ${seen.tag}; cd '/wt/base' && npm ci`),
    );
    const close = events.indexOf("close review");
    assert.ok(close > 0 && events.indexOf("close worktree base") > close);
    assert.ok(events.includes("discard factory/t-before /wt/base"));
  },
);

test(
  "a review that asks for no base opens no second worktree",
  { timeout: 5000 },
  async () => {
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
  },
);

test(
  "a base that cannot be checked out is a reason, and the sandbox still opens",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({
      createBase: async () => {
        throw new Error("fatal: invalid reference");
      },
    });
    const seen = await withBase(sandboxes, { revision: "gone" });
    assert.deepEqual(seen, {
      reason: "checkout-failed",
      detail: "fatal: invalid reference",
    });
    assert.ok(events.includes("sandbox review "));
  },
);

test(
  "a base whose dependencies do not install is a reason, and the head's own setup is unaffected",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({
      exec: async (command) =>
        command.includes("cd '/wt/base'")
          ? { exitCode: 1, stdout: "", stderr: "npm ERR! no lockfile" }
          : { exitCode: 0, stdout: "", stderr: "" },
    });
    const seen = await withBase(sandboxes);
    assert.deepEqual(seen, {
      reason: "install-failed",
      detail: "npm ERR! no lockfile",
    });
    assert.ok(events.includes("close worktree base"));
  },
);

test(
  "a refused mount opens the review sandbox again without it, with the reason recorded",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({ refuseMount: true });
    const seen = await withBase(sandboxes);
    assert.deepEqual(seen, {
      reason: "mount-refused",
      detail: "sandbox-exec: mount refused",
    });
    assert.deepEqual(
      events.filter((event) => event.startsWith("sandbox review")),
      ["sandbox review /wt/base", "sandbox review "],
    );
    assert.ok(events.includes("discard factory/t-before /wt/base"));
  },
);

test(
  "a second open that fails is the review's own failure",
  { timeout: 5000 },
  async () => {
    let headSetups = 0;
    const { sandboxes } = await open({
      refuseMount: true,
      exec: async (command) =>
        command === "npm ci" && ++headSetups > 1
          ? { exitCode: 1, stdout: "", stderr: "head setup broke" }
          : { exitCode: 0, stdout: "", stderr: "" },
    });
    await assert.rejects(withBase(sandboxes), /Setup command failed/u);
  },
);

test(
  "a refused mount during an abort ends the review without a second open",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({ refuseMount: true });
    const abort = new AbortController();
    abort.abort(new Error("run aborted"));
    await assert.rejects(
      withBase(sandboxes, { reviewSignal: abort.signal }),
      /run aborted|mount refused/u,
    );
    assert.ok(
      events.filter((event) => event.startsWith("sandbox review")).length < 2,
    );
  },
);

test(
  "a head setup failure is not retried as a refused mount",
  { timeout: 5000 },
  async () => {
    let headSetups = 0;
    const { sandboxes, events } = await open({
      exec: async (command) =>
        command === "npm ci" && ++headSetups > 1
          ? { exitCode: 1, stdout: "", stderr: "head setup broke" }
          : { exitCode: 0, stdout: "", stderr: "" },
    });
    await assert.rejects(withBase(sandboxes), /Setup command failed/u);
    assert.equal(
      events.filter((event) => event.startsWith("sandbox review")).length,
      1,
    );
  },
);

test(
  "a checkout that outlasts the cap is a reason, the review opens, and the late worktree is removed",
  { timeout: 5000 },
  async () => {
    const late = Promise.withResolvers<void>();
    const { sandboxes, events } = await open({
      baseCapMs: 40,
      createBase: () => late.promise,
    });
    const seen = await withBase(sandboxes);
    assert.deepEqual(seen, { reason: "time-cap" });
    assert.ok(
      !events.some((event) => event.startsWith("discard factory/t-before /wt")),
    );
    late.resolve();
    await sandboxes.close();
    assert.ok(events.includes("close worktree base"));
    assert.ok(events.includes("discard factory/t-before /wt/base"));
  },
);

test(
  "a setup that outlasts the cap is stopped, with the reason recorded",
  { timeout: 5000 },
  async () => {
    const stopped: string[] = [];
    const { sandboxes } = await open({
      baseCapMs: 60,
      exec: (command) =>
        command.includes("cd '/wt/base'")
          ? never()
          : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      stopTagged: async (tag) => {
        stopped.push(tag);
      },
    });
    const started = Date.now();
    const seen = (await withBase(sandboxes)) as { reason: string };
    assert.equal(seen.reason, "time-cap");
    assert.ok(Date.now() - started < 900);
    assert.ok(stopped.length >= 1);
  },
);

test(
  "the base's processes are stopped when the review ends, also when it fails",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open();
    await assert.rejects(
      withBase(sandboxes, {}, () => {
        throw new Error("review failed");
      }),
      /review failed/u,
    );
    const stop = events.indexOf("stop processes");
    assert.ok(stop > 0);
    assert.ok(stop < events.indexOf("discard factory/t-before /wt/base"));
  },
);

test(
  "a stop that cannot be confirmed keeps the base worktree and branch and only records it",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events, cleanupFailures, baseNotes } = await open({
      stopTagged: async () => {
        throw new Error("1 process(es) of the review's base are still running");
      },
    });
    const seen = (await withBase(sandboxes)) as { path: string };
    assert.equal(seen.path, "/wt/base");
    assert.ok(!events.includes("close worktree base"));
    assert.ok(
      !events.some((event) => event.startsWith("discard factory/t-before /wt")),
    );
    assert.deepEqual(cleanupFailures, []);
    assert.match(baseNotes[0]!, /still running.*kept/su);
    await sandboxes.close();
  },
);

test(
  "a base worktree that cannot be removed is recorded and does not fail the review or its close",
  { timeout: 5000 },
  async () => {
    const { sandboxes, cleanupFailures, baseNotes } = await open({
      discard: (_branch, path) => {
        if (path) throw new Error("worktree is locked");
      },
    });
    await withBase(sandboxes);
    await sandboxes.close();
    assert.deepEqual(cleanupFailures, []);
    assert.match(baseNotes[0]!, /worktree is locked/u);
  },
);

test(
  "a checkout that never arrives does not hang close, and the leftover is recorded",
  { timeout: 5000 },
  async () => {
    const { sandboxes, baseNotes } = await open({
      baseCapMs: 20,
      lateBaseWaitMs: 50,
      createBase: never,
    });
    assert.deepEqual(await withBase(sandboxes), { reason: "time-cap" });
    await sandboxes.close();
    assert.match(baseNotes[0]!, /still being created/u);
  },
);

test(
  "a leftover removal that hangs counts toward the cap",
  { timeout: 5000 },
  async () => {
    const { sandboxes } = await open({
      baseCapMs: 40,
      discard: (_branch, path) => (path ? undefined : never()),
    });
    assert.deepEqual(await withBase(sandboxes), { reason: "time-cap" });
  },
);

test(
  "an abort during the checkout ends the wait at once",
  { timeout: 5000 },
  async () => {
    const { sandboxes } = await open({ createBase: never });
    const abort = new AbortController();
    const waiting = withBase(sandboxes, { reviewSignal: abort.signal });
    setTimeout(() => abort.abort(new Error("run aborted")), 20);
    await assert.rejects(waiting, /run aborted/u);
  },
);

test(
  "a native run removes the base worktree once its processes are confirmed stopped",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({
      preserveBaselineWorktree: true,
    });
    await withBase(sandboxes);
    assert.ok(events.includes("close worktree base"));
    assert.ok(events.includes("discard factory/t-before /wt/base"));
  },
);

test(
  "a leftover base branch or worktree is removed before the base is created",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open();
    await withBase(sandboxes);
    const clean = events.indexOf("discard factory/t-before");
    assert.ok(clean >= 0);
    assert.ok(clean < events.indexOf("worktree factory/t-before mergebase"));
  },
);

test(
  "a base checkout that is not at the requested revision is a reason, and is not mounted",
  { timeout: 5000 },
  async () => {
    const { sandboxes, events } = await open({ isAtRevision: () => false });
    const seen = await withBase(sandboxes);
    assert.deepEqual(seen, { reason: "wrong-commit" });
    assert.ok(events.includes("sandbox review "));
    assert.ok(events.includes("discard factory/t-before /wt/base"));
  },
);
