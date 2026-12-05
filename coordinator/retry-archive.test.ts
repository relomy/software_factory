import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readFile,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveEndedRecord, archiveRetryCandidate } from "./retry-archive.mjs";
import { id, record } from "./retry-fixture.ts";

test("archive preserves exact bytes, private mode and is idempotent", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "retry-archive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = `${JSON.stringify(record("needs-human", { reasonKind: "question" }), null, 2)}\n`;
  const first = await archiveEndedRecord({
    stateDirectory: directory,
    taskId: "sample-task",
    text,
  });
  assert.deepEqual(
    await archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text,
    }),
    first
  );
  assert.equal(
    await readFile(join(directory, first.archivePath), "utf8"),
    text
  );
  assert.equal(
    (await stat(join(directory, first.archivePath))).mode & 0o777,
    0o600
  );
  assert.equal(
    (await stat(join(directory, "archive", "sample-task"))).mode & 0o777,
    0o700
  );
  await assert.rejects(
    archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text: text.replace("question", "other"),
    }),
    /different content/
  );
  assert.equal(
    await readFile(join(directory, first.archivePath), "utf8"),
    text
  );
});

test("archive replay refuses a regular file with unsafe permissions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "retry-archive-mode-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = JSON.stringify(record());
  const archive = () =>
    archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text,
    });
  const { archivePath } = await archive();
  const path = join(directory, archivePath);
  await chmod(path, 0o640);
  await assert.rejects(archive(), /private regular file/);
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  assert.equal(await readFile(path, "utf8"), text);
});

test("retry rejects IDs from the live history and from earlier archived runs", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "retry-archive-ids-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const archivedId = "123e4567-e89b-12d3-a456-426614174001";
  const archivedDiagnosticId = "123e4567-e89b-12d3-a456-426614174002";
  const liveEventId = "123e4567-e89b-12d3-a456-426614174003";
  const archived = record("needs-human", {
    reasonKind: "question",
    diagnosticsRunIds: [archivedDiagnosticId, archivedId],
    events: [archivedDiagnosticId, archivedId].map((runId) => ({
      type: "diagnostics-linked",
      runId,
    })),
  });
  const { archivePath } = await archiveEndedRecord({
    stateDirectory,
    taskId: archived.taskId,
    text: JSON.stringify(archived),
  });
  const live = record("needs-human", {
    reasonKind: "question",
    events: [
      { type: "diagnostics-linked", runId: liveEventId },
      ...record().events,
    ],
  });
  const statePath = join(stateDirectory, `${live.taskId}.json`);
  const bytes = JSON.stringify(live);
  await writeFile(statePath, bytes, { mode: 0o600 });
  await Promise.all(
    [archivedId, archivedDiagnosticId, liveEventId].map(async (runId) => {
      await assert.rejects(
        archiveRetryCandidate({
          statePath,
          stateDirectory,
          taskId: live.taskId,
          diagnosticsRunId: runId.toUpperCase(),
          task: { input: { head: "b".repeat(40), comments: ["new"] } },
        } as Parameters<typeof archiveRetryCandidate>[0]),
        /distinct diagnostics run id/
      );
    })
  );
  assert.equal(await readFile(statePath, "utf8"), bytes);
  assert.equal(
    await readFile(join(stateDirectory, archivePath), "utf8"),
    JSON.stringify(archived)
  );
  await assert.rejects(
    stat(join(stateDirectory, "archive", live.taskId, `${id}.json`)),
    { code: "ENOENT" }
  );
});
