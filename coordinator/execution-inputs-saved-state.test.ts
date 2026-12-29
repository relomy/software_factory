// What `readSavedState` does with the record a run saved: reads it as written, or refuses one whose shape the readers
// cannot rely on, so routing reports the record unavailable. The records are the engine's own output, edited one field
// at a time.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import {
  strandedRunningRun,
  task,
  withEnvironment,
} from "./abandon-fixture.ts";
import { endedByThisRun, readSavedState } from "./execution-inputs.ts";
import { readRecord } from "../scripts/test-support/json-reader.ts";

// A record `runTask` saved, as a crash would strand it, and the directory it was saved in.
async function withSavedRecord(
  body: (saved: {
    stateDirectory: string;
    path: string;
    record: Record<string, unknown>;
  }) => Promise<void>,
) {
  await withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const record = readRecord(await readFile(path, "utf8"));
    await body({ stateDirectory: environment.stateDirectory, path, record });
  });
}

test("a saved record is read as written, and a task with none has none", () =>
  withSavedRecord(async ({ stateDirectory, record }) => {
    assert.deepEqual(await readSavedState(stateDirectory, task.id), record);
    assert.equal(await readSavedState(stateDirectory, "task-2"), undefined);
  }));

test("a record of the wrong shape is refused, so routing reports the record unavailable", () =>
  withSavedRecord(async ({ stateDirectory, path, record }) => {
    const { taskId: _taskId, ...withoutTaskId } = record;
    for (const [name, contents] of [
      ["an array", "[]"],
      ["a record with no task id", JSON.stringify(withoutTaskId)],
      [
        "a record whose status is not text",
        JSON.stringify({ ...record, status: 3 }),
      ],
      [
        "a record whose events are not a list",
        JSON.stringify({ ...record, events: {} }),
      ],
      [
        "a record whose request is not an object",
        JSON.stringify({ ...record, request: "text" }),
      ],
      ["text that is not JSON", "{not json"],
    ] satisfies [string, string][]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Edit the one saved record and read it again, in turn.
      await writeFile(path, contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Edit the one saved record and read it again, in turn.
      await assert.rejects(
        readSavedState(stateDirectory, task.id),
        /unexpected shape|JSON/u,
        name,
      );
    }
  }));

test("an Explore record, whose report is the report's text, is read", () =>
  withSavedRecord(async ({ stateDirectory, path, record }) => {
    const explore = { ...record, kind: "explore", report: "# Report text" };
    await writeFile(path, JSON.stringify(explore));
    assert.deepEqual(await readSavedState(stateDirectory, task.id), explore);
  }));

test("a saved record is this run's end only when it links the run and names an end status", () =>
  withSavedRecord(async ({ stateDirectory }) => {
    const saved = await readSavedState(stateDirectory, task.id);
    assert.ok(saved);
    const { status: _status, ...withoutStatus } = saved;
    const linked = { ...saved, diagnosticsRunIds: ["run-1", "run-2"] };
    assert.equal(endedByThisRun(linked, "run-2"), linked);
    assert.equal(endedByThisRun(linked, "run-3"), undefined);
    assert.equal(
      endedByThisRun(
        { ...withoutStatus, diagnosticsRunIds: ["run-1"] },
        "run-1",
      ),
      undefined,
    );
    assert.equal(
      endedByThisRun({ ...saved, diagnosticsRunIds: [] }, "run-1"),
      undefined,
    );
    assert.equal(endedByThisRun(undefined, "run-1"), undefined);
  }));
