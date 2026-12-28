// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  read,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import type { RunTaskOptions } from "./run-task-types.ts";

type HookRange = Parameters<NonNullable<RunTaskOptions["hookGate"]>>[0];

interface RepositoryContext {
  runRepository: { repositoryPath: string };
  recordTaskWorkspace(path: string): Promise<unknown>;
  currentHead: string;
}

// The `runRepository` record a run saved in its state file.
const savedRepository = async (stateDirectory: string) => {
  const { runRepository } = await read(stateDirectory);
  assert.ok(isRecord(runRepository));
  return runRepository;
};

test("a new run initializes its repository once, before any phase, and every phase runs in it", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const events: string[] = [];
      const roots: string[] = [];
      const gateRanges: HookRange[] = [];
      const state = await runTask(
        task,
        {
          async run(phase: string, context: RepositoryContext) {
            events.push(phase);
            roots.push(context.runRepository.repositoryPath);
            if (phase === "implementation") {
              await context.recordTaskWorkspace("/run/repository/workspace");
              return { result: "implemented", head: editedHead };
            }
            if (phase === "checks") return { result: "passed" };
            return { result: "reviewed", reviewedHead: context.currentHead };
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
              (await savedRepository(stateDirectory)).status,
              "initializing",
            );
            await request.record(metadata);
            return metadata;
          },
          async hookGate(range) {
            gateRanges.push(range);
            return { detected: false, evidence: [], hookChanges: [] };
          },
        },
      );

      assert.deepEqual(events, [
        "initialize",
        "implementation",
        "checks",
        "review",
      ]);
      assert.deepEqual(roots, Array(3).fill("/run/repository"));
      const repository = state.runRepository;
      assert.ok(repository);
      assert.equal(repository.status, "initialized");
      assert.equal(repository.taskWorkspace, "/run/repository/workspace");
      // The recorded head follows the run's head so a saved run reopens at what the phases produced.
      assert.equal(repository.currentHead, editedHead);
      assert.deepEqual(gateRanges, [
        {
          base: startingCommit,
          head: editedHead,
          repositoryPath: "/run/repository",
        },
      ]);
      assert.deepEqual(await savedRepository(stateDirectory), repository);
    },
  ));

test("a failed initialization ends the run with its storage recorded and never starts a phase", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const phases: string[] = [];
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            phases.push(phase);
            return { result: "reviewed" };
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
        },
      ),
      /cannot be reproduced/u,
    );

    assert.deepEqual(phases, []);
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.match(String(saved.error), /cannot be reproduced/u);
    const repository = await savedRepository(stateDirectory);
    assert.equal(repository.repositoryPath, "/run/repository");
    assert.equal(repository.status, "initializing");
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
        },
      ),
      /blew up/u,
    );
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    const repository = await savedRepository(stateDirectory);
    assert.equal(repository.currentHead, editedHead);
    assert.equal(repository.status, "initialized");
  }));
