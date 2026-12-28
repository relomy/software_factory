// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  nativeFixture,
  checksSetupSandbox,
  setupRunner,
} from "./sandcastle-runner-native-fixtures.ts";
import { runnerWith, task } from "./sandcastle-runner-fixtures.ts";
import {
  noModelTurnScripted,
  type PhaseContext,
} from "./sandcastle-runner-fakes.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";

interface SetupChecksResult {
  result: string;
  findings: [string, ...string[]];
  setupFailure: {
    command: string;
    exitCode: number;
    timedOut: boolean;
    timeoutMs: number;
  };
}

const isSetupChecksResult = (value: unknown): value is SetupChecksResult =>
  isRecord(value) && typeof value.result === "string";

type ChecksContext = Omit<PhaseContext, "observation" | "recordSourceGitNotes">;

async function runChecks(
  runner: { run(phase: string, context: PhaseContext): Promise<unknown> },
  context: ChecksContext,
) {
  const result = await runner.run("checks", {
    ...context,
    observation: undefined,
    recordSourceGitNotes: () => {},
  });
  assert.ok(isSetupChecksResult(result));
  return result;
}

test("runner cleanup keeps rejecting after a worktree close failure", async () => {
  const testFixture = await nativeFixture();
  try {
    let failed = false;
    const runner = runnerWith({
      task: { ...task, input: { head: testFixture.head } },
      repositoryPath: testFixture.source,
      claudeTokenFile: testFixture.claudeTokenFile,
      diagnosticsDirectory: join(testFixture.root, "diagnostics"),
      cacheDirectory: join(testFixture.root, "cache"),
      runtimeDirectory: join(testFixture.root, "runtime"),
      resolveGitTool: () =>
        execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim(),
      sandboxProvider: (options: unknown) => ({
        provider: "fixture-seatbelt",
        options,
      }),
      createWorktreeImpl: async () => ({
        worktreePath: testFixture.source,
        async createSandbox() {
          return {
            worktreePath: testFixture.source,
            run: noModelTurnScripted,
            async exec(command: string) {
              const stdout =
                command === "git rev-parse HEAD"
                  ? testFixture.head
                  : command.startsWith("git status")
                    ? ""
                    : "[]";
              return { exitCode: 0, stdout, stderr: "" };
            },
            async close() {},
          };
        },
        async close() {
          if (!failed) {
            failed = true;
            throw new Error("native close failed");
          }
        },
      }),
    })();
    await runner.open();
    await assert.rejects(runner.close(), /native close failed/);
    await assert.rejects(runner.close(), /native close failed/);
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a checks attempt re-runs setup in its own sandbox first, so a correction's new head is set up again", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    const context = { currentHead: testFixture.head };
    assert.equal(
      (await runChecks(runner, { ...context, checkAttempt: 1 })).result,
      "passed",
    );
    assert.equal(
      (await runChecks(runner, { ...context, checkAttempt: 2 })).result,
      "passed",
    );
    assert.deepEqual(
      sandbox.commands.map((command) => command.replace(/^TMPDIR=\S+ /, "")),
      ["npm ci", "true", "npm ci", "true"],
    );
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup at head is a failed checks result with a `setup` finding and no check command run", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    sandbox.setupExit = 5;
    sandbox.setupStdout = "lockfile out of date";
    const result = await runChecks(runner, {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, [
      "setup exited with code 5: npm ci\nlockfile out of date",
    ]);
    assert.deepEqual(sandbox.commands, ["npm ci"]);
    // The next attempt (after a correction) sets up again, and passes.
    sandbox.setupExit = 0;
    const retry = await runChecks(runner, {
      currentHead: testFixture.head,
      checkAttempt: 2,
    });
    assert.equal(retry.result, "passed");
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a setup that times out in the checks sandbox is a `setup` finding that says whether any output was captured", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox, {
      commandTimeoutMs: 5,
    });
    const exec = sandbox.exec;
    sandbox.exec = (command, options) => {
      if (command !== "npm ci") return exec(command, options);
      options?.onLine?.("fetching packages");
      return new Promise(() => {});
    };
    const result = await runChecks(runner, {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.match(
      result.findings[0],
      /^setup timed out after 5ms: npm ci\nfetching packages$/,
    );
    assert.equal(result.setupFailure.timedOut, true);
    assert.equal(result.setupFailure.timeoutMs, 5);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a setup that times out before printing anything says no output was captured", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox, {
      commandTimeoutMs: 5,
    });
    const exec = sandbox.exec;
    sandbox.exec = (command, options) =>
      command === "npm ci" ? new Promise(() => {}) : exec(command, options);
    const result = await runChecks(runner, {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, [
      "setup timed out after 5ms: npm ci\n(no output was captured)",
    ]);
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});

test("fixture: a failing setup in the baseline sandbox is a `setup` finding too", async () => {
  const testFixture = await nativeFixture();
  try {
    const sandbox = checksSetupSandbox(testFixture);
    const runner = await setupRunner(testFixture, sandbox);
    sandbox.setupExit = 1;
    const result = await runChecks(runner, {
      baseline: true,
      head: testFixture.head,
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    assert.match(result.findings[0], /^setup exited with code 1: npm ci/);
    assert.equal(result.setupFailure.command, "npm ci");
    assert.equal(result.setupFailure.exitCode, 1);
    assert.equal(result.setupFailure.timedOut, false);
    assert.ok(sandbox.commands.every((command) => command === "npm ci"));
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});
