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
