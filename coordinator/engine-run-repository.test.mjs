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
              "initializing",
            );
            await request.record(metadata);
            return metadata;
          },
          async hookGate(range) {
            gateRanges.push(range);
            return { detected: false, evidence: [] };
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
      assert.equal(state.runRepository.status, "initialized");
      assert.equal(
        state.runRepository.taskWorkspace,
        "/run/repository/workspace",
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
        state.runRepository,
      );
    },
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
        },
      ),
      /cannot be reproduced/u,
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
        },
      ),
      /blew up/u,
    );
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.equal(saved.runRepository.currentHead, editedHead);
    assert.equal(saved.runRepository.status, "initialized");
  }));
