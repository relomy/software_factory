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
const task = {
  id: "independent-task",
  title: "Independent request",
  request: "Implement the described behavior.",
  input: {},
};
const editedHead = "4".repeat(40);

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withEnvironment(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-run-repo-"));
  const source = await mkdtemp(join(tmpdir(), "factory-run-repo-source-"));
  try {
    git(source, "init", "-q", "-b", "main");
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(join(source, "file.txt"), "one\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "one");
    const startingCommit = git(source, "rev-parse", "main");
    const metadata = {
      version: 1,
      repositoryPath: "/run/repository",
      sourcePath: source,
      startingCommit,
      currentHead: startingCommit,
      taskRef: "refs/heads/factory/independent-task",
      status: "initialized",
    };
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

const read = async (stateDirectory) =>
  JSON.parse(await readFile(join(stateDirectory, `${task.id}.json`), "utf8"));

test("a new run initializes its repository once, before any phase, and every phase runs in it", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const events = [];
      const roots = [];
      const gateRanges = [];
      const state = await runTask(
        task,
        {
          async run(phase, context) {
            events.push(phase);
            roots.push(context.runRepository.repositoryPath);
            if (phase === "implementation") {
              await context.recordTaskWorkspace("/run/repository/workspace");
              return { result: "implemented", head: editedHead };
            }
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository(request) {
            events.push("initialize");
            assert.equal(request.startingCommit, startingCommit);
            await request.record({ ...metadata, status: "initializing" });
            assert.equal(
              (await read(stateDirectory)).runRepository.status,
              "initializing"
            );
            await request.record(metadata);
            return metadata;
          },
          async hookGate(range) {
            gateRanges.push(range);
            return { detected: false, evidence: [] };
          },
        }
      );

      assert.deepEqual(events, [
        "initialize",
        "implementation",
        "checks",
        "review",
      ]);
      assert.deepEqual(roots, Array(3).fill("/run/repository"));
      assert.equal(state.runRepository.status, "initialized");
      assert.equal(
        state.runRepository.taskWorkspace,
        "/run/repository/workspace"
      );
      // The recorded head follows the run's head so a saved run reopens at what the phases produced.
      assert.equal(state.runRepository.currentHead, editedHead);
      assert.deepEqual(gateRanges, [
        {
          base: startingCommit,
          head: editedHead,
          repositoryPath: "/run/repository",
        },
      ]);
      assert.deepEqual(
        (await read(stateDirectory)).runRepository,
        state.runRepository
      );
    }
  ));

test("a failed initialization ends the run with its storage recorded and never starts a phase", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const phases = [];
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            phases.push(phase);
            return { result: "approved" };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record({ ...metadata, status: "initializing" });
            throw new Error("Independent run hooks cannot be reproduced");
          },
        }
      ),
      /cannot be reproduced/u
    );

    assert.deepEqual(phases, []);
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.match(saved.error, /cannot be reproduced/u);
    assert.equal(saved.runRepository.repositoryPath, "/run/repository");
    assert.equal(saved.runRepository.status, "initializing");
  }));

test("a phase failure keeps the recorded run repository and its head", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "implementation")
              return { result: "implemented", head: editedHead };
            throw new Error("sandbox check blew up");
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record(metadata);
            return metadata;
          },
        }
      ),
      /blew up/u
    );
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.equal(saved.runRepository.currentHead, editedHead);
    assert.equal(saved.runRepository.status, "initialized");
  }));

test("a saved independent run refuses legacy resume rather than falling back to the source", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const path = join(stateDirectory, `${task.id}.json`);
      const runOptions = {
        coordinatorIdentity,
        startFromMain: { repositoryPath: source },
        async initializeRunRepository({ record }) {
          await record(metadata);
          return metadata;
        },
      };
      const aborted = new AbortController();
      const state = await runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "implementation")
              return { result: "implemented", head: editedHead };
            aborted.abort();
            return { result: "failed", findings: ["lint"] };
          },
        },
        stateDirectory,
        { ...runOptions, signal: aborted.signal }
      );
      assert.equal(state.status, "checks-failed");
      const before = await readFile(path, "utf8");
      const calls = [];
      await assert.rejects(
        runTask(
          { ...task, input: { head: startingCommit } },
          { run: async (phase) => calls.push(phase) },
          stateDirectory,
          { coordinatorIdentity, resumeChecks: true }
        ),
        /independent run repository/u
      );
      assert.deepEqual(calls, []);
      assert.equal(await readFile(path, "utf8"), before);
    }
  ));
