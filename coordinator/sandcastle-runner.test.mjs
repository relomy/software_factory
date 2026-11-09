import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detachRootForSandcastle, ensureLocalBranch, SandcastlePhaseRunner } from "./sandcastle-runner.mjs";

const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40), specRevision: "2".repeat(40) },
};

test("task repository setup accepts the local branch created by clone --no-checkout", async () => {
  const repositoryPath = await mkdtemp(join(tmpdir(), "factory-branch-test-"));
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
    execFileSync("git", ["-C", repositoryPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "seed"]);
    const head = execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repositoryPath, "update-ref", "refs/remotes/origin/main", head]);

    assert.doesNotThrow(() => ensureLocalBranch("git", repositoryPath, "main"));
    assert.equal(execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], { encoding: "utf8" }).trim(), head);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("task branch creation starts at the pinned base and rejects a reused branch at another head", async () => {
  const repositoryPath = await mkdtemp(join(tmpdir(), "factory-pinned-branch-test-"));
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
    execFileSync("git", ["-C", repositoryPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "seed"]);
    const baseHead = execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], { encoding: "utf8" }).trim();

    assert.doesNotThrow(() => ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead));
    assert.equal(execFileSync("git", ["-C", repositoryPath, "rev-parse", "factory/task-123"], { encoding: "utf8" }).trim(), baseHead);
    const tree = execFileSync("git", ["-C", repositoryPath, "rev-parse", "main^{tree}"], { encoding: "utf8" }).trim();
    const advancedHead = execFileSync("git", ["-C", repositoryPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit-tree", tree, "-p", baseHead, "-m", "advance task branch"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repositoryPath, "update-ref", "refs/heads/factory/task-123", advancedHead]);
    assert.throws(
      () => ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead),
      /expected pinned base/,
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("detached task clone root releases its branch for Sandcastle's named worktree", async () => {
  const repositoryPath = await mkdtemp(join(tmpdir(), "factory-detached-root-test-"));
  const worktreePath = `${repositoryPath}-worktree`;
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
    execFileSync("git", ["-C", repositoryPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "seed"]);
    const head = execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], { encoding: "utf8" }).trim();

    detachRootForSandcastle("git", repositoryPath, head);
    assert.equal(execFileSync("git", ["-C", repositoryPath, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(), "HEAD");
    execFileSync("git", ["-C", repositoryPath, "worktree", "add", "--quiet", worktreePath, "main"]);
    assert.equal(execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), head);
  } finally {
    await rm(worktreePath, { recursive: true, force: true });
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("read-only preflight captures the exact denied write result and confirms no probe was created", async () => {
  const runner = makeRunner();
  const commands = [];
  runner.sandbox = {
    async exec(command) {
      commands.push(command);
      if (command.startsWith("touch ")) return { exitCode: 1, stderr: "touch: Operation not permitted" };
      return { exitCode: 0, stderr: "" };
    },
  };

  await runner.assertWorktreeReadOnly();

  assert.deepEqual(commands.map((command) => command.split(" ")[0]), ["touch", "test"]);
  assert.deepEqual(runner.readOnlyPreflight, {
    command: commands[0].replaceAll("'", ""),
    exitCode: 1,
    stderr: "touch: Operation not permitted",
    probeAbsent: true,
  });
});

test("read-only preflight rejects a successful or unexplained write probe", async () => {
  const runner = makeRunner();
  runner.sandbox = { async exec() { return { exitCode: 0, stderr: "" }; } };
  await assert.rejects(runner.assertWorktreeReadOnly(), /did not demonstrate a denied worktree write/);
});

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
