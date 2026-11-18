// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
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

test("a new task-file run roots every phase in its run repository, never the source", () =>
  withSource(async ({ source, stateDir, args, root }) => {
    const recorded = runners();
    const code = await quiet(args(), {
      createPhaseRunner: recorded.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      [...new Set(recorded.phases.map(({ phase }) => phase))],
      ["implementation", "checks", "review"]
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
