// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function makeSourceRepository() {
  const repository = await mkdtemp(join(tmpdir(), "factory-direct-source-"));
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "user.email", "factory@example.invalid");
  git(repository, "config", "user.name", "Factory Test");
  await writeFile(join(repository, "file.txt"), "one\n");
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", "one");
  return repository;
}

const directTask = {
  id: "direct-task",
  title: "Direct request",
  request: "Implement the described behavior.",
  input: {
    comments: ["Use the existing loader."],
  },
};

function directRunner(calls, observed = {}) {
  return {
    async run(phase, context) {
      calls.push(phase);
      if (phase === "implementation") {
        observed.currentHead = context.currentHead;
        observed.baseHead = context.task.input.head;
        observed.startingCommit = context.startingCommit;
        return { result: "implemented", head: "4".repeat(40) };
      }
      if (phase === "checks") return { result: "passed" };
      return {
        result: "approved",
        reviewedHead: context.currentHead,
      };
    },
  };
}

async function withEnvironment(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-direct-state-"));
  const repository = await makeSourceRepository();
  try {
    await body({ stateDirectory, repository });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
}

test("direct implementation run starts at the main tip without uncommitted work", () =>
  withEnvironment(async ({ stateDirectory, repository }) => {
    const mainTip = git(repository, "rev-parse", "main");
    git(repository, "checkout", "-q", "-b", "side");
    await writeFile(join(repository, "file.txt"), "side commit\n");
    git(repository, "commit", "-qam", "side");
    await writeFile(join(repository, "file.txt"), "uncommitted edit\n");
    await writeFile(join(repository, "untracked.txt"), "scratch\n");

    const calls = [];
    const observed = {};
    const state = await runTask(
      directTask,
      directRunner(calls, observed),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository },
      }
    );

    assert.deepEqual(calls, ["implementation", "checks", "review"]);
    assert.equal(state.status, "human-review");
    assert.equal(state.startingCommit, mainTip);
    assert.equal(observed.startingCommit, mainTip);
    assert.equal(observed.currentHead, mainTip);
    assert.equal(observed.baseHead, mainTip);
    assert.deepEqual(state.request, {
      title: "Direct request",
      request: "Implement the described behavior.",
      comments: ["Use the existing loader."],
    });
    assert.equal(state.implementationParent, undefined);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "direct-task.json"), "utf8")
    );
    assert.equal(saved.startingCommit, mainTip);
    assert.equal(saved.currentHead, "4".repeat(40));
    // The source checkout's uncommitted work was neither consumed nor altered.
    assert.equal(
      await readFile(join(repository, "file.txt"), "utf8"),
      "uncommitted edit\n"
    );
  }));

test("each new direct run re-resolves the current main tip and preserves earlier records", () =>
  withEnvironment(async ({ stateDirectory, repository }) => {
    const firstTip = git(repository, "rev-parse", "main");
    await runTask(directTask, directRunner([]), stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: repository },
    });
    const firstBytes = await readFile(join(stateDirectory, "direct-task.json"));

    await writeFile(join(repository, "file.txt"), "two\n");
    git(repository, "commit", "-qam", "two");
    const secondTip = git(repository, "rev-parse", "main");
    assert.notEqual(firstTip, secondTip);

    const second = await runTask(
      { ...directTask, id: "direct-task-2" },
      directRunner([]),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository },
      }
    );
    assert.equal(second.startingCommit, secondTip);
    assert.deepEqual(
      await readFile(join(stateDirectory, "direct-task.json")),
      firstBytes
    );
  }));

test("direct run fails before invoking a runner when main cannot be resolved", () =>
  withEnvironment(async ({ stateDirectory, repository }) => {
    git(repository, "branch", "-m", "main", "trunk");
    const calls = [];
    await assert.rejects(
      runTask(directTask, directRunner(calls), stateDirectory, {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository },
      }),
      (error) => {
        assert.match(error.message, /Cannot resolve main/);
        assert.equal(error.cause, undefined);
        return true;
      }
    );
    assert.deepEqual(calls, []);
    await assert.rejects(readFile(join(stateDirectory, "direct-task.json")), {
      code: "ENOENT",
    });
    // No arbitrary baseline selector: a ref option does not rescue the run.
    await assert.rejects(
      runTask(directTask, directRunner([]), stateDirectory, {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository, ref: "trunk" },
      }),
      /Cannot resolve main/
    );
    // The single-active-run lease was released, so a corrected invocation can proceed.
    git(repository, "branch", "-m", "trunk", "main");
    const state = await runTask(directTask, directRunner([]), stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: repository },
    });
    assert.equal(state.startingCommit, git(repository, "rev-parse", "main"));
  }));

test("direct run cannot be combined with resume modes", () =>
  withEnvironment(async ({ stateDirectory }) => {
    for (const extra of [{ resumeChecks: true }]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        runTask(directTask, directRunner([]), stateDirectory, {
          coordinatorIdentity,
          startFromMain: { repositoryPath: "/nonexistent" },
          ...extra,
        }),
        /Direct implementation/
      );
    }
  }));

test("a task head that is not the current main tip is refused", () =>
  withEnvironment(async ({ stateDirectory, repository }) => {
    await assert.rejects(
      runTask(
        { ...directTask, input: { ...directTask.input, head: "9".repeat(40) } },
        directRunner([]),
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: repository },
        }
      ),
      /current main tip/
    );
  }));
