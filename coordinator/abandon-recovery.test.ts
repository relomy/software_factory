// Recovery after an abandonment: an abandoned run is refused before its repository is reopened or any phase runs, in
// every saved shape, while an ordinary stranded run still recovers. No runner, GitHub or model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { runTask } from "./engine.ts";
import { classifyRecovery } from "./recovery-classification.ts";
import {
  abandon,
  coordinatorIdentity,
  exists,
  hookGate,
  lockPathOf,
  savedChecksFailedRun,
  strandedRunningRun,
  task,
  withEnvironment,
} from "./abandon-fixture.ts";
import { hasCurrentHead, savedRecord } from "./abandon-record-fixtures.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import { text } from "./shape-parsers.ts";

test("recovery refuses an abandoned run before its repository is reopened or any phase runs, while an ordinary one still recovers", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory, startingCommit } = environment;
    const { path } = await strandedRunningRun(environment);
    const resume = (extra?: RunTaskOptions) =>
      runTask(
        { ...task, input: { head: startingCommit } },
        {
          async run(phase: string, context: { currentHead: string }) {
            calls.push(phase);
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          hookGate,
          reopenRunRepository(saved: unknown) {
            reopened.push(saved);
            assert.ok(hasCurrentHead(saved));
            return saved;
          },
          ...extra,
        },
      );
    const calls: string[] = [];
    const reopened: unknown[] = [];
    // Control: the same stranded record recovers when nobody abandoned it.
    const stranded = await readFile(path, "utf8");
    assert.equal((await resume()).status, "human-review");
    assert.deepEqual(calls, ["checks", "review"]);
    assert.equal(reopened.length, 1);

    await writeFile(path, stranded);
    calls.length = 0;
    reopened.length = 0;
    await abandon(stateDirectory);
    const abandoned = await readFile(path, "utf8");
    // Independent running/failed recovery: the abandoned record is `failed` with its implementation result.
    await assert.rejects(resume(), /abandoned by the operator/u);
    assert.deepEqual([calls, reopened], [[], []]);
    assert.equal(await readFile(path, "utf8"), abandoned);
    assert.equal(await exists(lockPathOf(stateDirectory)), false);
  }));

test("recovery refuses an abandoned terminal checks-failed run before reopening anything", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory, startingCommit } = environment;
    const path = await savedChecksFailedRun(environment);
    const resume = () =>
      runTask(
        { ...task, input: { head: startingCommit } },
        { run: async () => assert.fail("no phase may run") },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          hookGate,
          reopenRunRepository() {
            assert.fail("the repository must not be reopened");
          },
        },
      );
    const saved = await readFile(path, "utf8");
    await abandon(stateDirectory);
    const after = savedRecord(await readFile(path, "utf8"));
    assert.equal(after.status, "checks-failed");
    assert.deepEqual(after.findings, savedRecord(saved).findings);
    await assert.rejects(resume(), /abandoned by the operator/u);
    assert.equal(
      await readFile(path, "utf8"),
      JSON.stringify(after, null, 2) + "\n",
    );
  }));

test("the recovery classifier reports an abandoned attempt ineligible in every saved shape", () => {
  const abandonedEvent = { type: "operator-abandoned" };
  const report = { implementationReport: { result: "done" } };
  for (const status of ["running", "failed", "checks-failed", "human-review"]) {
    const ordinary = {
      status,
      runRepository: { status: "initialized" },
      ...report,
    };
    const abandoned = {
      ...ordinary,
      events: [{ type: "retry" }, abandonedEvent],
    };
    const verdict = classifyRecovery(abandoned);
    assert.equal(verdict.interrupted, false, status);
    assert.match(
      text(verdict.unrecoverable, "unrecoverable"),
      /abandoned by the operator/u,
      status,
    );
  }
  // Non-abandoned classification is unchanged.
  assert.deepEqual(
    classifyRecovery({
      status: "running",
      runRepository: { status: "initialized" },
      ...report,
      events: [{ type: "retry" }],
    }),
    { interrupted: true, unrecoverable: undefined },
  );
});
