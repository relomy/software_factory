// A stopped `update-branch` run (an Actions cancel or timeout reaches it as an aborted signal) cleans up after itself:
// the record is concluded, the lease is released, `agent:in-progress` is gone, and nothing is pushed afterwards. Real
// git and the real activity tracker over a fake label transport; the command wiring is in `update-branch-signal.test.ts`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { assertCanonicalAdmission } from "./activity.ts";
import { gitChildEnv } from "./git-env.ts";
import { runUpdateBranch } from "./update-branch.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;

const WORKING = "agent:in-progress";
const ATTENTION = "agent:needs-attention";

async function withScenario(body: (context: Context) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-abort-"));
  try {
    await body(scenario(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const behind = (context: Context) => {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "b.txt": "base\n" });
  context.clone();
};
const conflicting = (context: Context) => {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "a.txt": seedWith(3, "base line") });
  context.clone();
};

function run(
  context: Context,
  signal: AbortSignal | undefined,
  overrides: Parameters<Context["dependencies"]>[0] = {},
) {
  const dependencies = context.dependencies({ ...overrides, signal });
  return runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    dependencies,
  );
}

const realGit = (cwd: string, args: string[]) =>
  Promise.resolve(execFileSync("git", args, { cwd, env: gitChildEnv() }));

/** What a stopped run must leave behind, whatever stopped it. */
async function assertCleanedUp(context: Context) {
  const [name] = readdirSync(context.state).filter((file) =>
    file.startsWith("update-branch-"),
  );
  const saved = JSON.parse(
    readFileSync(join(context.state, name!), "utf8"),
  ) as {
    status?: string;
    updateBranch: { outcome: string };
  };
  assert.equal(saved.status, undefined, "the record no longer says running");
  assert.equal(saved.updateBranch.outcome, "needs-human");
  assert.equal(
    existsSync(join(context.state, "active-task.lock")),
    false,
    "the lease is released",
  );
  assert.ok(!context.labels.includes(WORKING), "agent:in-progress is gone");
  // The record is one admission accepts for the next run.
  await assertCanonicalAdmission({
    stateDirectory: context.state,
    selectedTaskId: "review-9",
    repo: "owner/repo",
  });
}

test("a run stopped while its checks run pushes nothing, says so, and cleans up", () =>
  withScenario(async (context) => {
    behind(context);
    const before = context.remoteHead();
    const controller = new AbortController();
    const result = await run(context, controller.signal, {
      runChecks: () => {
        controller.abort(new Error("Received SIGTERM"));
        // The checks themselves came out green: the run still must not push.
        return Promise.resolve({ passed: true });
      },
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(result.exitCode, 3);
    assert.equal(context.remoteHead(), before, "nothing was pushed");
    assert.match(context.comments.join("\n"), /Nothing was pushed/u);
    assert.match(context.comments.join("\n"), /Received SIGTERM/u);
    await assertCleanedUp(context);
    assert.deepEqual(context.labels, [ATTENTION]);
  }));

test("a run stopped by a runner that throws the abort reason ends the same way", () =>
  withScenario(async (context) => {
    behind(context);
    const before = context.remoteHead();
    const controller = new AbortController();
    const result = await run(context, controller.signal, {
      runChecks: () => {
        controller.abort(new Error("Run exceeded its deadline"));
        return Promise.reject(controller.signal.reason);
      },
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(context.remoteHead(), before);
    assert.match(context.comments.join("\n"), /Run exceeded its deadline/u);
    await assertCleanedUp(context);
  }));

test("a run stopped during the conflict phase pushes nothing even when the model resolved the conflict", () =>
  withScenario(async (context) => {
    conflicting(context);
    const before = context.remoteHead();
    const controller = new AbortController();
    let checked = false;
    const result = await run(context, controller.signal, {
      resolveConflict: ((request: { worktree: string }) => {
        writeFileSync(
          join(request.worktree, "a.txt"),
          seedWith(3, "both lines"),
        );
        controller.abort(new Error("Received SIGINT"));
        return Promise.resolve({ result: "resolved" });
      }) as never,
      runChecks: () => {
        checked = true;
        return Promise.resolve({ passed: true });
      },
    });
    assert.equal(result.outcome, "needs-human");
    assert.equal(checked, false, "no checks run for a stopped run");
    assert.equal(context.remoteHead(), before);
    await assertCleanedUp(context);
  }));

test("a signal that is already aborted when the run starts pushes nothing and still concludes", () =>
  withScenario(async (context) => {
    behind(context);
    const before = context.remoteHead();
    const controller = new AbortController();
    controller.abort(new Error("Received SIGTERM"));
    const result = await run(context, controller.signal);
    assert.equal(result.outcome, "needs-human");
    assert.equal(context.remoteHead(), before);
    await assertCleanedUp(context);
  }));

test("the checks and the conflict phase are given the run's signal, so they can stop their child processes", () =>
  withScenario(async (context) => {
    conflicting(context);
    const controller = new AbortController();
    const seen: unknown[] = [];
    await run(context, controller.signal, {
      resolveConflict: ((request: {
        signal?: AbortSignal;
        worktree: string;
      }) => {
        seen.push(request.signal);
        writeFileSync(
          join(request.worktree, "a.txt"),
          seedWith(3, "both lines"),
        );
        return Promise.resolve({ result: "resolved" });
      }) as never,
      runChecks: (_commit: string, { signal }: { signal?: AbortSignal }) => {
        seen.push(signal);
        return Promise.resolve({ passed: true });
      },
    });
    assert.deepEqual(seen, [controller.signal, controller.signal]);
  }));

test("a run stopped after its push went through reports the push, not nothing", () =>
  withScenario(async (context) => {
    behind(context);
    const before = context.remoteHead();
    const controller = new AbortController();
    const result = await run(context, controller.signal, {
      network: async (cwd: string, args: string[]) => {
        const out = await realGit(cwd, args);
        if (args[0] === "push") controller.abort(new Error("Received SIGTERM"));
        return out;
      },
    });
    assert.notEqual(context.remoteHead(), before, "the branch was pushed");
    assert.equal(result.outcome, "updated");
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(context.comments.join("\n"), /Nothing was pushed/u);
    assert.match(
      context.comments.join("\n"),
      /Merged `main` into this branch/u,
    );
    assert.ok(!context.labels.includes(WORKING));
    assert.equal(existsSync(join(context.state, "active-task.lock")), false);
  }));

test("a stopped run does not block the next one", () =>
  withScenario(async (context) => {
    behind(context);
    const controller = new AbortController();
    await run(context, controller.signal, {
      runChecks: () => {
        controller.abort(new Error("Received SIGTERM"));
        return Promise.resolve({ passed: true });
      },
    });
    const next = await run(context, undefined);
    assert.equal(next.outcome, "updated");
    assert.deepEqual(context.labels, []);
  }));

const recordPath = (context: Context) => {
  const name = readdirSync(context.state).find((file) =>
    file.startsWith("update-branch-"),
  );
  assert.ok(name);
  return join(context.state, name);
};

test("a signal that arrives while the checks' sandbox closes saves the run's end during the close", () =>
  withScenario(async (context) => {
    behind(context);
    const controller = new AbortController();
    let status: unknown = "unread";
    await run(context, controller.signal, {
      runChecks: async (_commit, { close }) => {
        await close({
          close: async () => {
            controller.abort(new Error("Received SIGTERM"));
            // The save is asynchronous. The limit is well inside the close's own window.
            const limit = Date.now() + 20_000;
            do {
              // oxlint-disable-next-line eslint/no-await-in-loop -- Look again only after the pause.
              await new Promise((resolve) => setTimeout(resolve, 10));
              const saved = readJson(readFileSync(recordPath(context), "utf8"));
              assert.ok(isRecord(saved));
              status = saved.status;
            } while (status === "running" && Date.now() < limit);
          },
        });
        return { passed: true };
      },
    });
    assert.equal(status, undefined, "the record no longer says running");
  }));

test("a run whose end cannot be saved before the close still closes the checks' sandbox", () =>
  withScenario(async (context) => {
    behind(context);
    const controller = new AbortController();
    let closed = false;
    await assert.rejects(
      run(context, controller.signal, {
        runChecks: async (_commit, { close }) => {
          // A directory where the record is saved makes each save fail.
          const path = recordPath(context);
          rmSync(path);
          mkdirSync(join(path, "blocked"), { recursive: true });
          controller.abort(new Error("Received SIGTERM"));
          await close({ close: () => void (closed = true) });
          return { passed: true };
        },
      }),
    );
    assert.equal(closed, true, "the close ran although the save failed");
  }));
