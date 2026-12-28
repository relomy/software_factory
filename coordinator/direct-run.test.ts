// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PhaseContext } from "./run-task-types.ts";
import { runTask } from "./engine.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};

async function makeSourceRepository() {
  const repository = createScratchRepo(
    await mkdtemp(join(tmpdir(), "factory-direct-source-")),
  );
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

// The context the engine hands the implementation phase, with the task it runs.
interface DirectContext extends PhaseContext {
  task: { input: { head?: string } };
}

interface Observed {
  currentHead?: string;
  baseHead?: string;
  startingCommit?: string;
}

function directRunner(calls: string[], observed: Observed = {}) {
  return {
    async run(phase: string, context: DirectContext) {
      calls.push(phase);
      if (phase === "implementation") {
        observed.currentHead = context.currentHead;
        observed.baseHead = context.task.input.head;
        observed.startingCommit = context.startingCommit;
        return { result: "implemented", head: "4".repeat(40) };
      }
      if (phase === "checks") return { result: "passed" };
      return {
        result: "reviewed",
        reviewedHead: context.currentHead,
      };
    },
  };
}

async function withEnvironment(
  body: (environment: {
    stateDirectory: string;
    repository: string;
  }) => Promise<void>,
) {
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

    const calls: string[] = [];
    const observed: Observed = {};
    const state = await runTask(
      directTask,
      directRunner(calls, observed),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository },
      },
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
    const saved = readJson(
      await readFile(join(stateDirectory, "direct-task.json"), "utf8"),
    );
    assert.ok(isRecord(saved));
    assert.equal(saved.startingCommit, mainTip);
    assert.equal(saved.currentHead, "4".repeat(40));
    // The source checkout's uncommitted work was neither consumed nor altered.
    assert.equal(
      await readFile(join(repository, "file.txt"), "utf8"),
      "uncommitted edit\n",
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
      },
    );
    assert.equal(second.startingCommit, secondTip);
    assert.deepEqual(
      await readFile(join(stateDirectory, "direct-task.json")),
      firstBytes,
    );
  }));

test("direct run fails before invoking a runner when main cannot be resolved", () =>
  withEnvironment(async ({ stateDirectory, repository }) => {
    git(repository, "branch", "-m", "main", "trunk");
    const calls: string[] = [];
    await assert.rejects(
      runTask(directTask, directRunner(calls), stateDirectory, {
        coordinatorIdentity,
        startFromMain: { repositoryPath: repository },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Cannot resolve main/);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.deepEqual(calls, []);
    await assert.rejects(readFile(join(stateDirectory, "direct-task.json")), {
      code: "ENOENT",
    });
    // No arbitrary baseline selector: a ref option does not rescue the run.
    const withRef = { repositoryPath: repository, ref: "trunk" };
    await assert.rejects(
      runTask(directTask, directRunner([]), stateDirectory, {
        coordinatorIdentity,
        startFromMain: withRef,
      }),
      /Cannot resolve main/,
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
        /Direct implementation/,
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
        },
      ),
      /current main tip/,
    );
  }));
