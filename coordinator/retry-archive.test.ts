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
import { archiveEndedRecord, archiveRetryCandidate } from "./retry-archive.ts";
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

test("a retry's retryOf names the saved status and the reason kind its basis implies, and the archive keeps the record unedited", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "retry-archive-of-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const preExisting = {
    checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }],
  };
  const cases = [
    [record("needs-human", { reasonKind: "question" }), "question", "question"],
    [record("needs-human", { reasonKind: "blocked" }), "blocked", "blocked"],
    [
      record("needs-human", { reasonKind: "invalid-pr-text" }),
      "invalid-pr-text",
      "invalid-pr-text",
    ],
    // A checks-failed record saved before reason kinds derives its basis from the check attempts and implies no kind.
    [record("checks-failed", preExisting), "pre-existing", null],
    // A saved checks-failed reason kind implies its basis.
    [
      record("checks-failed", { reasonKind: "pre-existing" }),
      "pre-existing",
      "pre-existing",
    ],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure: {
          command: "npm ci",
          exitCode: 1,
          timedOut: false,
          output: "",
          commit: "a".repeat(40),
        },
        reasonKind: "setup-on-starting-commit",
      }),
      "setup",
      "setup",
    ],
    [
      record("needs-human", { reasonKind: "invalid-result" }),
      "invalid-result",
      "invalid-result",
    ],
    // A `failed` record has no reason kind; its basis is the status.
    [record("failed"), "failed", "failed"],
    [
      record("checks-failed", { reasonKind: "correction-budget-spent" }),
      "correction-budget-spent",
      "correction-budget-spent",
    ],
    [
      record("checks-failed", { reasonKind: "unknown-failures" }),
      "unknown-failures",
      "unknown-failures",
    ],
  ] as const;
  for (const [index, [saved, basis, reasonKind]] of cases.entries()) {
    const runId = `123e4567-e89b-12d3-a456-42661417410${index}`;
    const live = {
      ...saved,
      taskId: `sample-task-${index}`,
      diagnosticsRunIds: [runId],
      events: [{ type: "diagnostics-linked", runId }],
    };
    const statePath = join(stateDirectory, `${live.taskId}.json`);
    const bytes = JSON.stringify(live);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case writes and archives its own record.
    await writeFile(statePath, bytes, { mode: 0o600 });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case writes and archives its own record.
    const retry = await archiveRetryCandidate({
      statePath,
      stateDirectory,
      taskId: live.taskId,
      diagnosticsRunId: "123e4567-e89b-12d3-a456-426614174999",
      task: { input: { head: "b".repeat(40), comments: ["new"] } },
    });
    assert.deepEqual(
      [retry.retryOf.status, retry.retryOf.reasonKind, retry.event.basis],
      [saved.status, reasonKind, basis],
      basis
    );
    assert.equal(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each case writes and archives its own record.
      await readFile(join(stateDirectory, retry.retryOf.archivePath), "utf8"),
      bytes
    );
  }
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
        }),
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
