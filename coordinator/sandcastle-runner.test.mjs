import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";

const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40), specRevision: "2".repeat(40) },
};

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
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({ exitCode: 0, stdout: "passed", stderr: "" });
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

test("timed out checks retain streamed stdout while the sandbox closes", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) => written.set(name, contents);
  runner.execWithDeadline = (command, _milliseconds, signal) =>
    SandcastlePhaseRunner.prototype.execWithDeadline.call(runner, command, 5, signal);
  runner.sandbox = {
    exec: async (_command, { onLine }) => {
      onLine("partial output before timeout");
      return new Promise(() => {});
    },
    close: async () => { runner.sandbox = undefined; },
  };
  await assert.rejects(runner.run("checks", { checkAttempt: 2, currentHead: "b".repeat(40) }), (error) => {
    assert.deepEqual(error.diagnostics, [
      "check-attempt-002-check-01.stdout",
      "check-attempt-002-check-01.error.json",
    ]);
    assert.match(error.message, /10-minute limit/);
    return true;
  });
  assert.equal(written.get("check-attempt-002-check-01.stdout"), "partial output before timeout");
  assert.deepEqual(JSON.parse(written.get("check-attempt-002-check-01.error.json")), {
    result: "error",
    head: "b".repeat(40),
    attempt: 2,
    check: "check-01",
    reason: "Deterministic check exceeded its 10-minute limit",
    partialOutput: { stdout: "captured", stderr: "unavailable", stdoutTruncated: false },
  });
});

test("aborted checks retain reason and write durable diagnostics with the attempt head", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.writeDiagnostic = async (name, contents) => written.set(name, contents);
  runner.sandbox = {
    exec: async (_command, { onLine }) => {
      onLine("before cancellation");
      controller.abort(expectedReason);
      return new Promise(() => {});
    },
    close: async () => { runner.sandbox = undefined; },
  };
  const controller = new AbortController();
  const expectedReason = new Error("operator cancelled");
  const pending = runner.run("checks", { checkAttempt: 3, currentHead: "a".repeat(40), signal: controller.signal });

  await assert.rejects(pending, (error) => {
    assert.deepEqual(error.diagnostics, [
      "check-attempt-003-check-01.stdout",
      "check-attempt-003-check-01.error.json",
    ]);
    return true;
  });
  assert.equal(written.get("check-attempt-003-check-01.stdout"), "before cancellation");
  assert.deepEqual(JSON.parse(written.get("check-attempt-003-check-01.error.json")), {
    result: "error",
    head: "a".repeat(40),
    attempt: 3,
    check: "check-01",
    reason: expectedReason.message,
    partialOutput: { stdout: "captured", stderr: "unavailable", stdoutTruncated: false },
  });
});

test("successful check diagnostics retain complete stdout and stderr", async () => {
  const runner = makeRunner();
  const written = new Map();
  runner.open = async () => {};
  runner.prepareCheckEnvironment = async () => tmpdir();
  runner.execWithDeadline = async () => ({ exitCode: 0, stdout: "complete stdout", stderr: "complete stderr" });
  runner.writeDiagnostic = async (name, contents) => written.set(name, contents);

  const result = await runner.run("checks", { checkAttempt: 4 });

  assert.equal(result.result, "passed");
  assert.deepEqual(result.diagnostics, [
    "check-attempt-004-check-01.stdout",
    "check-attempt-004-check-01.stderr",
  ]);
  assert.equal(written.get(result.diagnostics[0]), "complete stdout");
  assert.equal(written.get(result.diagnostics[1]), "complete stderr");
});

function makeRunner() {
  return new SandcastlePhaseRunner({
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
}
