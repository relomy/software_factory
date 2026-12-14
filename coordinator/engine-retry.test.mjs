import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { executionRun } from "./execution-run.ts";
import { acquireLease } from "./lease.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize Git env scrubbing for this test's temporary repositories.
import "./test-git-env.ts";
import { runTask } from "./engine.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const runId = "123e4567-e89b-12d3-a456-426614174000";
const newRunId = "123e4567-e89b-12d3-a456-426614174001";
const identity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };
const task = {
  id: "retry-task",
  title: "Retry",
  request: "Do work",
  input: { comments: ["new comment"] },
};

test("retryEnded replays interrupted staging and replaces the live record without observed absence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-"));
  const source = await mkdtemp(join(tmpdir(), "engine-retry-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  createScratchRepo(source);
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const old = {
    taskId: task.id,
    status: "needs-human",
    reasonKind: "question",
    sourceAssociation: { repo: "owner/repo", issue: 286 },
    runRepository: { status: "initialized" },
    request: { title: "Retry", request: "Do work", comments: [] },
    startingCommit: git(source, "rev-parse", "main"),
    currentHead: git(source, "rev-parse", "main"),
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }],
    history: [],
    implementationReport: { edited: true },
    events2: "preserve",
  };
  old.events.push({ type: "task-ended" });
  const bytes = `${JSON.stringify(old, null, 2)}\n`;
  const statePath = join(directory, `${task.id}.json`);
  await writeFile(statePath, bytes, { mode: 0o600 });
  const archiveDirectory = join(directory, "archive", task.id);
  await mkdir(archiveDirectory, { recursive: true, mode: 0o700 });
  const archivePath = join(archiveDirectory, `${runId}.json`);
  const stagingPath = join(
    archiveDirectory,
    ".123e4567-e89b-42d3-a456-426614174000.tmp",
  );
  // The normal archive publication interrupted after linking, before cleanup.
  await writeFile(stagingPath, bytes, { mode: 0o600, flag: "wx" });
  await link(stagingPath, archivePath);

  let finished = false;
  const readThroughReplacement = async () => {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sample the same pathname throughout the first replacement.
      const sample = await readFile(statePath, "utf8");
      if (sample !== bytes) return JSON.parse(sample);
      if (finished) return undefined;
    }
  };
  const reader = readThroughReplacement();
  const [state, firstReplacement] = await Promise.all([
    runTask(
      task,
      {
        async run(phase) {
          if (phase === "implementation") {
            const live = JSON.parse(
              await readFile(join(directory, `${task.id}.json`), "utf8"),
            );
            assert.equal(live.status, "running");
            assert.equal(executionRun(live, task.id).runId, newRunId);
            assert.equal(live.startingCommit, git(source, "rev-parse", "main"));
            await reader;
          }
          return { result: "question", questions: ["Need a decision"] };
        },
      },
      directory,
      {
        coordinatorIdentity: identity,
        startFromMain: { repositoryPath: source },
        retryEnded: true,
        diagnosticsRunId: newRunId,
      },
    ).finally(() => {
      finished = true;
    }),
    reader,
  ]);
  assert.equal(firstReplacement.status, "running");
  assert.equal(executionRun(firstReplacement, task.id).runId, newRunId);
  assert.deepEqual(await readdir(archiveDirectory), [`${runId}.json`]);
  assert.equal((await stat(archivePath)).nlink, 1);
  const archive = await readFile(archivePath, "utf8");
  assert.equal(archive, bytes);
  assert.deepEqual(state.diagnosticsRunIds, [newRunId]);
  assert.notEqual(state.diagnosticsRunIds?.at(-1), runId);
  assert.deepEqual(Object.keys(state.retryOf).sort(), [
    "archivePath",
    "digest",
    "reasonKind",
    "runId",
    "status",
  ]);
  assert.equal(state.retryOf.status, "needs-human");
  assert.deepEqual(state.sourceAssociation, old.sourceAssociation);
  assert.equal(state.retryOf.reasonKind, "question");
  assert.equal(state.runNumber, 2);
  assert.equal(
    state.retryOf.digest,
    createHash("sha256").update(archive).digest("hex"),
  );
  assert.equal(state.retryOf.archivePath.startsWith("/"), false);
  assert.equal((await stat(join(directory, "archive"))).mode & 0o777, 0o700);
  assert.ok(
    state.events.some(
      (event) =>
        event.type === "retry" &&
        event.fromRunId === runId &&
        event.basis === "question" &&
        event.previousImplementationEdited === true,
    ),
  );
  assert.equal(state.startingCommit, git(source, "rev-parse", "main"));
  assert.equal(
    JSON.parse(await readFile(join(directory, `${task.id}.json`), "utf8"))
      .status,
    "needs-human",
  );
});

test("refused retries preserve the live record and create no archive", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-refusal-"));
  const source = await mkdtemp(join(tmpdir(), "engine-retry-refusal-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  createScratchRepo(source);
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const old = {
    taskId: task.id,
    status: "needs-human",
    reasonKind: "correction-exhausted",
    sourceAssociation: { repo: "owner/repo", issue: 286 },
    runRepository: { status: "initialized" },
    request: { title: "Retry", request: "Do work", comments: [] },
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }],
    history: [],
  };
  const statePath = join(directory, `${task.id}.json`);
  async function refuses(record, message, options = {}) {
    const bytes = `${JSON.stringify(record, null, 2)}\n`;
    await writeFile(statePath, bytes, { mode: 0o600 });
    await assert.rejects(
      runTask(task, {}, directory, {
        coordinatorIdentity: identity,
        startFromMain: { repositoryPath: source },
        retryEnded: true,
        diagnosticsRunId: newRunId,
        ...options,
      }),
      message,
    );
    assert.equal(await readFile(statePath, "utf8"), bytes);
    await assert.rejects(stat(join(directory, "archive")), { code: "ENOENT" });
  }
  await refuses(old, /not retryable/);
  const eligible = { ...old, reasonKind: "question" };
  for (const diagnosticsRunId of [
    undefined,
    "invalid",
    runId,
    runId.toUpperCase(),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each refusal uses the same live path and lease.
    await refuses(eligible, /requires a (valid|distinct) diagnostics run id/, {
      diagnosticsRunId,
    });
  }
  await writeFile(
    join(directory, "other.json"),
    JSON.stringify({ taskId: "other", status: "running" }),
  );
  await refuses(eligible, /other.json is an unresolved running execution/, {
    activity: {
      canonicalDirectory: directory,
      source: eligible.sourceAssociation,
    },
  });
  await acquireLease(directory, "other");
  await refuses(eligible, /Another task holds the single-active-task lease/);
});

test("retryEnded option guards run before acquiring a lease", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-guards-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    ...[
      { retryEnded: true },
      { retryEnded: true, startFromMain: {}, resumeChecks: true },
      { retryEnded: true, startFromMain: {}, resumePublication: true },
      { retryEnded: true, startFromMain: {}, reviewPullRequest: {} },
    ].map(async (options) => {
      await assert.rejects(
        runTask(task, {}, directory, options),
        /Retrying an ended run requires/,
      );
      await assert.rejects(readFile(join(directory, "active-task.lock")), {
        code: "ENOENT",
      });
    }),
  ]);
});

test("a failed run that a source-git guard stopped retries: archived byte for byte, started from the current main tip", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-failed-"));
  const source = await mkdtemp(join(tmpdir(), "engine-retry-failed-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  createScratchRepo(source);
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const startingCommit = git(source, "rev-parse", "main");
  await writeFile(join(source, "file"), "main moved\n");
  git(source, "commit", "-q", "-am", "main moved");
  const tip = git(source, "rev-parse", "main");
  assert.notEqual(tip, startingCommit);
  const old = {
    taskId: task.id,
    status: "failed",
    failedPhase: "implementation",
    sourceAssociation: { repo: "owner/repo", issue: 296 },
    runRepository: { status: "initialized" },
    request: { title: "Retry", request: "Do work", comments: [] },
    startingCommit,
    currentHead: startingCommit,
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }, { type: "task-ended" }],
    history: [],
    sourceGitDiff: { path: "/old/run/diff", lines: 4 },
  };
  const bytes = `${JSON.stringify(old, null, 2)}\n`;
  const statePath = join(directory, `${task.id}.json`);
  await writeFile(statePath, bytes, { mode: 0o600 });
  // No new issue comment: a failed run needs no new input.
  const state = await runTask(
    { ...task, input: { comments: [] } },
    {
      async run() {
        return { result: "question", questions: ["Need a decision"] };
      },
    },
    directory,
    {
      coordinatorIdentity: identity,
      startFromMain: { repositoryPath: source },
      retryEnded: true,
      diagnosticsRunId: newRunId,
    },
  );
  assert.equal(
    await readFile(
      join(directory, "archive", task.id, `${runId}.json`),
      "utf8",
    ),
    bytes,
  );
  assert.equal(state.taskId, task.id);
  assert.equal(state.startingCommit, tip);
  assert.equal(state.runNumber, 2);
  assert.equal(state.retryOf.status, "failed");
  assert.equal(state.retryOf.runId, runId);
  assert.equal(state.sourceGitDiff, undefined);
  assert.ok(
    state.events.some(
      (event) =>
        event.type === "retry" &&
        event.fromRunId === runId &&
        event.basis === "failed",
    ),
  );
});
