import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withSource(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-cli-independent-task-"))
  );
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "task-one", request: "Do it.", input: { head } })
    );
    const stateDir = join(root, "state");
    await body({
      root,
      source,
      taskPath,
      stateDir,
      args: (...extra) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        join(root, "codex"),
        "--branch",
        "factory/task-one",
        ...extra,
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function quiet(args, deps) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await main(args, deps);
  } finally {
    console.log = log;
    console.error = error;
  }
}

// A phase runner that records the context each phase was given.
function runners(handlers = {}) {
  const phases = [];
  return {
    phases,
    createPhaseRunner: () => ({
      async run(phase, context) {
        phases.push({ phase, context });
        if (handlers[phase]) return handlers[phase](context);
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation")
          return { result: "implemented", head: context.currentHead };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    }),
  };
}

const readState = async (stateDir) =>
  JSON.parse(await readFile(join(stateDir, "task-one.json"), "utf8"));

const setupFailure = () => {
  const error = new Error("sandbox setup rejected before model");
  error.preModelSetupFailure = true;
  return error;
};
const failingSetup = () =>
  runners({
    readiness: () => {
      throw setupFailure();
    },
  });

test("a new task-file run roots every phase in its run repository, never the source", () =>
  withSource(async ({ source, stateDir, args, root }) => {
    const recorded = runners();
    const code = await quiet(args(), {
      createPhaseRunner: recorded.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      [...new Set(recorded.phases.map(({ phase }) => phase))],
      ["readiness", "implementation", "checks", "review"]
    );
    const repositoryPath = join(
      root,
      "state",
      "runtime",
      "task-one",
      "repository"
    );
    for (const { context } of recorded.phases) {
      assert.equal(context.runRepository.repositoryPath, repositoryPath);
      assert.notEqual(context.runRepository.repositoryPath, source);
    }
    assert.equal(
      (await readState(stateDir)).runRepository.status,
      "initialized"
    );
  }));

test("a new readiness-only run uses independent run storage", () =>
  withSource(async ({ source, stateDir, args }) => {
    const recorded = runners();
    const code = await quiet(args("--readiness-only"), {
      createPhaseRunner: recorded.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      recorded.phases.map(({ phase }) => phase),
      ["readiness"]
    );
    const [{ context }] = recorded.phases;
    assert.notEqual(context.runRepository.repositoryPath, source);
    assert.match(context.runRepository.repositoryPath, /runtime\/task-one\//u);
    assert.equal((await readState(stateDir)).runRepository.sourcePath, source);
  }));

test("--retry-setup recovers a saved independent run without --readiness-only, reopening its recorded repository", () =>
  withSource(async ({ source, stateDir, args }) => {
    const failing = failingSetup();
    assert.notEqual(
      await quiet(args("--readiness-only"), {
        createPhaseRunner: failing.createPhaseRunner,
      }),
      0
    );
    const saved = await readState(stateDir);
    assert.equal(saved.status, "failed");
    const repositoryPath = saved.runRepository.repositoryPath;

    const retried = runners();
    const code = await quiet(args("--retry-setup"), {
      createPhaseRunner: retried.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      retried.phases.map(({ phase }) => phase),
      ["readiness"]
    );
    assert.equal(
      retried.phases[0].context.runRepository.repositoryPath,
      repositoryPath
    );
    assert.notEqual(repositoryPath, source);
    const after = await readState(stateDir);
    assert.equal(after.status, "readiness-complete");
    assert.equal(after.runRepository.repositoryPath, repositoryPath);
  }));

test("--retry-setup on an independent run whose repository is gone fails actionably, keeping the saved run", () =>
  withSource(async ({ stateDir, args }) => {
    const failing = failingSetup();
    await quiet(args("--readiness-only"), {
      createPhaseRunner: failing.createPhaseRunner,
    });
    const saved = await readState(stateDir);
    await rm(saved.runRepository.repositoryPath, {
      recursive: true,
      force: true,
    });
    const before = await readFile(join(stateDir, "task-one.json"), "utf8");
    const retried = runners();
    const errors = [];
    const logError = console.error;
    console.error = (message) => errors.push(String(message));
    let code;
    try {
      code = await main(args("--retry-setup"), {
        createPhaseRunner: retried.createPhaseRunner,
      });
    } finally {
      console.error = logError;
    }
    assert.notEqual(code, 0);
    assert.match(
      errors.join("\n"),
      /Run repository validation failed at .*storage retained/u
    );
    assert.deepEqual(retried.phases, []);
    assert.equal(
      await readFile(join(stateDir, "task-one.json"), "utf8"),
      before
    );
  }));

test("--retry-setup keeps its --resume-checks exclusion and the legacy readiness-only retry", () =>
  withSource(async ({ stateDir, args, source, taskPath }) => {
    await assert.rejects(
      quiet(args("--retry-setup", "--resume-checks"), {}),
      /--retry-setup cannot be combined with --resume-checks/u
    );
    // A legacy (source-rooted) readiness-only run is retried exactly as before.
    const legacy = (...extra) => [
      "run",
      "--task",
      taskPath,
      "--repo",
      source,
      "--state-dir",
      stateDir,
      "--readiness-only",
      ...extra,
    ];
    const failing = failingSetup();
    await quiet(legacy(), { createPhaseRunner: failing.createPhaseRunner });
    assert.equal((await readState(stateDir)).runRepository, undefined);
    const retried = runners();
    assert.equal(
      await quiet(legacy("--retry-setup"), {
        createPhaseRunner: retried.createPhaseRunner,
      }),
      0
    );
    assert.equal(retried.phases[0].context.runRepository, undefined);
  }));
