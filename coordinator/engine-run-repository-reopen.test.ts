// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  savedFailedRun,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

interface RepositoryContext {
  runRepository: { repositoryPath: string };
  currentHead: string;
}

type HookRange = Parameters<NonNullable<RunTaskOptions["hookGate"]>>[0];

// A reopened run repository: the saved record, which names the head it is at.
const reopenSaved = (saved: unknown) => {
  assert.ok(isRecord(saved));
  const { currentHead } = saved;
  assert.ok(typeof currentHead === "string");
  return { ...saved, currentHead };
};

test("a saved independent run is recovered by reopening its recorded repository and resumes at the exact head without a model phase", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      await savedFailedRun({
        stateDirectory,
        source,
        startingCommit,
        metadata,
      });
      const reopened: Record<string, unknown>[] = [];
      const calls: string[] = [];
      const roots: string[] = [];
      const state = await runTask(
        { ...task, input: { head: startingCommit } },
        {
          async run(phase: string, context: RepositoryContext) {
            calls.push(phase);
            roots.push(context.runRepository.repositoryPath);
            assert.equal(context.currentHead, editedHead);
            if (phase === "checks") return { result: "passed" };
            return { result: "reviewed", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          reopenRunRepository(saved) {
            const repository = reopenSaved(saved);
            reopened.push(repository);
            return repository;
          },
          async hookGate(range: HookRange) {
            assert.equal(range.repositoryPath, "/run/repository");
            return { detected: false, evidence: [], hookChanges: [] };
          },
        },
      );

      assert.equal(reopened.length, 1);
      const [first] = reopened;
      assert.ok(first);
      assert.equal(first.currentHead, editedHead);
      assert.equal(first.taskWorkspace, "/run/repository/workspace");
      assert.deepEqual(calls, ["checks", "review"]);
      assert.deepEqual(roots, ["/run/repository", "/run/repository"]);
      assert.equal(state.runRepository?.currentHead, editedHead);
      assert.ok(
        state.events.some(
          (event) => event.type === "resume" && event.operation === "checks",
        ),
      );
    },
  ));

test("recovery that cannot reopen the recorded repository fails actionably and leaves the saved run untouched", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const path = await savedFailedRun({
        stateDirectory,
        source,
        startingCommit,
        metadata,
      });
      const before = await readFile(path, "utf8");
      const resume = (extra: RunTaskOptions) =>
        runTask(
          { ...task, input: { head: startingCommit } },
          {
            run: async () => assert.fail("no phase may run"),
          },
          stateDirectory,
          { coordinatorIdentity, resumeChecks: true, ...extra },
        );

      // No reopen capability: the source checkout is never a fallback.
      await assert.rejects(
        resume({}),
        /no run repository reopen capability.*\/run\/repository.*retained untouched/su,
      );
      assert.equal(await readFile(path, "utf8"), before);

      await assert.rejects(
        resume({
          reopenRunRepository() {
            throw new Error(
              "Run repository validation failed at /run/repository: recorded workspace head differs; storage retained",
            );
          },
        }),
        /workspace head differs; storage retained/u,
      );
      assert.equal(await readFile(path, "utf8"), before);

      // The saved run's own record is internally inconsistent: refuse rather than choose a head.
      const inconsistent = readJson(before);
      assert.ok(isRecord(inconsistent));
      assert.ok(isRecord(inconsistent.runRepository));
      inconsistent.runRepository.currentHead = startingCommit;
      await writeFile(path, JSON.stringify(inconsistent));
      await assert.rejects(
        resume({ reopenRunRepository: reopenSaved }),
        /records head .* but the run's head is/u,
      );
      assert.equal(await readFile(path, "utf8"), JSON.stringify(inconsistent));
    },
  ));

test("an interrupted initialization or a non-resumable independent run is refused with its storage named and retained", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const path = join(stateDirectory, `${task.id}.json`);
      await assert.rejects(
        runTask(
          task,
          { run: async () => ({ result: "reviewed" }) },
          stateDirectory,
          {
            coordinatorIdentity,
            startFromMain: { repositoryPath: source },
            async initializeRunRepository({ record }) {
              await record({ ...metadata, status: "initializing" });
              throw new Error("killed");
            },
          },
        ),
        /killed/u,
      );
      const before = await readFile(path, "utf8");
      const resumeTask = { ...task, input: { head: startingCommit } };
      for (const extra of [{ resumeChecks: true }])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(
          runTask(
            resumeTask,
            { run: async () => assert.fail("no phase may run") },
            stateDirectory,
            {
              coordinatorIdentity,
              ...extra,
              reopenRunRepository: reopenSaved,
            },
          ),
          /run repository at \/run\/repository .*retained untouched/su,
        );
      assert.equal(await readFile(path, "utf8"), before);
    },
  ));
