// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import {
  makeRunner,
  stubChecksSandbox,
  task,
  useSandbox,
  withoutGuard,
} from "./sandcastle-runner-fixtures.mjs";

test("each deterministic check attempt writes distinct diagnostic files", async () => {
  const runner = new SandcastlePhaseRunner({
    task,
    repositoryPath: "/repo",
    branch: "factory/check-test",
    model: "gpt-6-luna",
    codexHome: "/task/codex-home",
    checks: ["npm test"],
    diagnosticsDirectory: "/task/diagnostics",
    cacheDirectory: "/task/cache",
    runtimeDirectory: "/task/runtime",
  });
  const written = [];
  withoutGuard(runner);
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({
    exitCode: 0,
    stdout: "passed",
    stderr: "",
  });
  runner.writeDiagnostic = async (name) => written.push(name);

  const first = await runner.run("checks", { checkAttempt: 1 });
  const second = await runner.run("checks", { checkAttempt: 2 });

  assert.deepEqual(first.diagnostics, [
    "check-attempt-001-check-01.stdout",
    "check-attempt-001-check-01.stderr",
  ]);
  assert.deepEqual(second.diagnostics, [
    "check-attempt-002-check-01.stdout",
    "check-attempt-002-check-01.stderr",
  ]);
  assert.equal(new Set(written).size, 4);
});

test("each check runs under a 5-minute limit", async () => {
  const runner = makeRunner();
  const limits = [];
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async () => {};
  runner.execWithDeadline = async (_command, milliseconds) => {
    limits.push(milliseconds);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  await runner.run("checks", { checkAttempt: 1 });
  assert.deepEqual(limits, [5 * 60 * 1000]);
});

test("timed out checks retain streamed stdout while the sandbox closes", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  runner.execWithDeadline = (command, _milliseconds, signal, sandbox) =>
    SandcastlePhaseRunner.prototype.execWithDeadline.call(
      runner,
      command,
      5,
      signal,
      sandbox
    );
  useSandbox(runner, {
    exec: async (_command, { onLine }) => {
      onLine("partial output before timeout");
      return new Promise(() => {});
    },
    close: async () => {},
  });
  await assert.rejects(
    runner.run("checks", { checkAttempt: 2, currentHead: "b".repeat(40) }),
    (error) => {
      assert.deepEqual(error.diagnostics, [
        "check-attempt-002-check-01.stdout",
        "check-attempt-002-check-01.error.json",
      ]);
      assert.match(error.message, /5-minute limit/);
      return true;
    }
  );
  assert.equal(
    written.get("check-attempt-002-check-01.stdout"),
    "partial output before timeout"
  );
  assert.deepEqual(
    JSON.parse(written.get("check-attempt-002-check-01.error.json")),
    {
      result: "error",
      head: "b".repeat(40),
      attempt: 2,
      check: "check-01",
      reason: "Deterministic check exceeded its 5-minute limit",
      partialOutput: {
        stdout: "captured",
        stderr: "unavailable",
        stdoutTruncated: false,
      },
    }
  );
});

test("aborted checks retain reason and write durable diagnostics with the attempt head", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  useSandbox(runner, {
    exec: async (_command, { onLine }) => {
      onLine("before cancellation");
      controller.abort(expectedReason);
      return new Promise(() => {});
    },
    close: async () => {},
  });
  const controller = new AbortController();
  const expectedReason = new Error("operator cancelled");
  const pending = runner.run("checks", {
    checkAttempt: 3,
    currentHead: "a".repeat(40),
    signal: controller.signal,
  });

  await assert.rejects(pending, (error) => {
    assert.deepEqual(error.diagnostics, [
      "check-attempt-003-check-01.stdout",
      "check-attempt-003-check-01.error.json",
    ]);
    return true;
  });
  assert.equal(
    written.get("check-attempt-003-check-01.stdout"),
    "before cancellation"
  );
  assert.deepEqual(
    JSON.parse(written.get("check-attempt-003-check-01.error.json")),
    {
      result: "error",
      head: "a".repeat(40),
      attempt: 3,
      check: "check-01",
      reason: expectedReason.message,
      partialOutput: {
        stdout: "captured",
        stderr: "unavailable",
        stdoutTruncated: false,
      },
    }
  );
});

test("successful check diagnostics retain complete stdout and stderr", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  stubChecksSandbox(runner);
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({
    exitCode: 0,
    stdout: "complete stdout",
    stderr: "complete stderr",
  });
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);

  const result = await runner.run("checks", { checkAttempt: 4 });

  assert.equal(result.result, "passed");
  assert.deepEqual(result.diagnostics, [
    "check-attempt-004-check-01.stdout",
    "check-attempt-004-check-01.stderr",
  ]);
  assert.equal(written.get(result.diagnostics[0]), "complete stdout");
  assert.equal(written.get(result.diagnostics[1]), "complete stderr");
});

test("baseline checks run in a throwaway checks sandbox at the baseline commit, with their own diagnostics", async () => {
  const runner = makeRunner();
  const written = new Map();
  const sandboxes = [];
  const baselineCommit = "9".repeat(40);
  runner.open = async () => {};
  runner.writeDiagnostic = async (name, contents) =>
    written.set(name, contents);
  runner.prepareCheckEnvironment = async (sandbox) => {
    sandboxes.push(["prepare", sandbox.name]);
    return tmpdir();
  };
  runner.execWithDeadline = async (
    _command,
    _milliseconds,
    _signal,
    sandbox
  ) => {
    sandboxes.push(["exec", sandbox.name]);
    return { exitCode: 1, stdout: "out", stderr: "err" };
  };
  runner.taskSandboxes = {
    withBaselineChecks: async (commit, use) => {
      sandboxes.push(["baseline", commit]);
      return use({ name: "baseline" });
    },
  };

  const result = await runner.run("checks", {
    baseline: true,
    head: baselineCommit,
    checkAttempt: 2,
  });

  assert.equal(result.result, "failed");
  assert.match(result.findings[0], /^check-01 exited with code 1/);
  assert.deepEqual(sandboxes, [
    ["baseline", baselineCommit],
    ["prepare", "baseline"],
    ["exec", "baseline"],
  ]);
  assert.deepEqual(result.diagnostics, [
    "check-baseline-attempt-002-check-01.stdout",
    "check-baseline-attempt-002-check-01.stderr",
  ]);
});
