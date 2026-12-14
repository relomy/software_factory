import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resumeOrStartRun } from "./saved-run-resume.ts";
import { record } from "./retry-fixture.ts";

test("resumeOrStartRun archives the ended record before starting the retry run", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const statePath = join(stateDirectory, "sample-task.json");
  const bytes = JSON.stringify(record("failed"));
  await writeFile(statePath, bytes, { mode: 0o600 });
  const task = {
    id: "sample-task",
    input: { head: "b".repeat(40), comments: ["new"] },
  };
  const state = await resumeOrStartRun({
    task,
    statePath,
    stateDirectory,
    resumeChecks: false,
    coordinatorIdentity: {},
    executionConfig: {},
    intervention: undefined,
    reopenRunRepository: undefined,
    suppliedSource: undefined,
    resumePublication: false,
    retryEnded: true,
    diagnosticsRunId: "123e4567-e89b-12d3-a456-426614174999",
  });
  assert.equal(state.runNumber, 2);
  assert.equal(
    await readFile(
      join(
        stateDirectory,
        (state.retryOf as { archivePath: string }).archivePath,
      ),
      "utf8",
    ),
    bytes,
  );
  assert.equal(state.events.at(1)?.type, "retry");
});

test("resumeOrStartRun refuses a retry when no saved run exists", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  await assert.rejects(
    resumeOrStartRun({
      task: { id: "sample-task", input: { head: "b".repeat(40) } },
      statePath: join(stateDirectory, "missing.json"),
      stateDirectory,
      resumeChecks: false,
      coordinatorIdentity: {},
      executionConfig: {},
      intervention: undefined,
      reopenRunRepository: undefined,
      suppliedSource: undefined,
      resumePublication: false,
      retryEnded: true,
      diagnosticsRunId: undefined,
    }),
    /No saved ended run exists/,
  );
});
