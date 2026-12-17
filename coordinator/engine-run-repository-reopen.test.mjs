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

test("a saved independent run is recovered by reopening its recorded repository and resumes at the exact head without a model phase", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      await savedFailedRun({ stateDirectory, source, metadata });
      const reopened = [];
      const calls = [];
      const roots = [];
      const state = await runTask(
        { ...task, input: { head: startingCommit } },
        {
          async run(phase, context) {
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
            reopened.push(saved);
            return saved;
          },
          async hookGate(range) {
            assert.equal(range.repositoryPath, "/run/repository");
            return { detected: false, evidence: [] };
          },
        },
      );

      assert.equal(reopened.length, 1);
      assert.equal(reopened[0].currentHead, editedHead);
      assert.equal(reopened[0].taskWorkspace, "/run/repository/workspace");
      assert.deepEqual(calls, ["checks", "review"]);
      assert.deepEqual(roots, ["/run/repository", "/run/repository"]);
      assert.equal(state.runRepository.currentHead, editedHead);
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
      const path = await savedFailedRun({ stateDirectory, source, metadata });
      const before = await readFile(path, "utf8");
      const resume = (extra) =>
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
      const inconsistent = JSON.parse(before);
      inconsistent.runRepository.currentHead = startingCommit;
      await writeFile(path, JSON.stringify(inconsistent));
      await assert.rejects(
        resume({ reopenRunRepository: (saved) => saved }),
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
              reopenRunRepository: (saved) => saved,
            },
          ),
          /run repository at \/run\/repository .*retained untouched/su,
        );
      assert.equal(await readFile(path, "utf8"), before);
    },
  ));
