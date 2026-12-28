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
  runPhase,
  setupRunner,
} from "./sandcastle-runner-native-fixtures.ts";
import { runnerWith, task } from "./sandcastle-runner-fixtures.ts";
import { noModelTurnScripted } from "./sandcastle-runner-fakes.ts";
import type { SetupFailure } from "./sandbox-setup.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";

// A checks result as `runChecks` (sandcastle-runner/check-execution.ts) returns it: a failed setup adds `findings`
// (one `setupFinding` text) and `setupFailure` (the `SetupFailure` it was built from).
interface ChecksResult {
  result: string;
  findings?: string[];
  setupFailure?: SetupFailure;
}

const isSetupFailure = (value: unknown): value is SetupFailure =>
  isRecord(value) &&
  typeof value.command === "string" &&
  typeof value.output === "string" &&
  (value.exitCode === null || typeof value.exitCode === "number") &&
  (value.timedOut === undefined || typeof value.timedOut === "boolean") &&
  (value.timeoutMs === undefined || typeof value.timeoutMs === "number");

const isChecksResult = (value: unknown): value is ChecksResult =>
  isRecord(value) &&
  typeof value.result === "string" &&
  (value.findings === undefined ||
    (Array.isArray(value.findings) &&
      value.findings.every((finding) => typeof finding === "string"))) &&
  (value.setupFailure === undefined || isSetupFailure(value.setupFailure));

async function runChecks(
  runner: Parameters<typeof runPhase>[0],
  context: Parameters<typeof runPhase>[2],
) {
  const result = await runPhase(runner, "checks", context);
  assert.ok(isChecksResult(result));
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
      assert.ok(options?.onLine);
      options.onLine("fetching packages");
      return new Promise(() => {});
    };
    const result = await runChecks(runner, {
      currentHead: testFixture.head,
      checkAttempt: 1,
    });
    assert.equal(result.result, "failed");
    const [finding] = result.findings ?? [];
    assert.ok(finding && result.setupFailure);
    assert.match(
      finding,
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
    const [finding] = result.findings ?? [];
    assert.ok(finding && result.setupFailure);
    assert.match(finding, /^setup exited with code 1: npm ci/);
    assert.equal(result.setupFailure.command, "npm ci");
    assert.equal(result.setupFailure.exitCode, 1);
    assert.equal(result.setupFailure.timedOut, false);
    assert.ok(sandbox.commands.every((command) => command === "npm ci"));
    await runner.close();
  } finally {
    await rm(testFixture.root, { recursive: true, force: true });
  }
});
