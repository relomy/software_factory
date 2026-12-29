import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { endedByThisRun, readSavedState } from "./execution-inputs.ts";

async function stateWith(contents: string) {
  const directory = await mkdtemp(join(tmpdir(), "saved-state-"));
  await writeFile(join(directory, "task-1.json"), contents);
  return directory;
}

test("a saved record is read as written, and a task with none has none", async () => {
  const directory = await stateWith(
    JSON.stringify({ taskId: "task-1", status: "failed", runNumber: 2 }),
  );
  assert.deepEqual(await readSavedState(directory, "task-1"), {
    taskId: "task-1",
    status: "failed",
    runNumber: 2,
  });
  assert.equal(await readSavedState(directory, "task-2"), undefined);
});

for (const [name, contents] of [
  ["an array", "[]"],
  ["a record with no task id", JSON.stringify({ status: "failed" })],
  [
    "a record whose status is not text",
    JSON.stringify({ taskId: "task-1", status: 3 }),
  ],
  [
    "a record whose events are not a list",
    JSON.stringify({ taskId: "task-1", events: {} }),
  ],
  [
    "a record whose request is not an object",
    JSON.stringify({ taskId: "task-1", request: "text" }),
  ],
  ["text that is not JSON", "{not json"],
] as const)
  test(`${name} is refused, so routing reports the record unavailable`, async () => {
    const directory = await stateWith(contents);
    await assert.rejects(readSavedState(directory, "task-1"));
  });

test("a saved record is this run's end only when it links the run and names an end status", () => {
  const ended = {
    taskId: "task-1",
    status: "failed",
    diagnosticsRunIds: ["run-1", "run-2"],
  };
  assert.equal(endedByThisRun(ended, "run-2"), ended);
  assert.equal(endedByThisRun(ended, "run-3"), undefined);
  assert.equal(
    endedByThisRun({ taskId: "task-1", diagnosticsRunIds: ["run-1"] }, "run-1"),
    undefined,
  );
  assert.equal(
    endedByThisRun({ taskId: "task-1", status: "failed" }, "run-1"),
    undefined,
  );
  assert.equal(endedByThisRun(undefined, "run-1"), undefined);
});
