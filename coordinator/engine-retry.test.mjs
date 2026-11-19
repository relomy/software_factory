import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { executionRun } from "./execution-run.mjs";
import { acquireLease } from "./lease.mjs";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize Git env scrubbing for this test's temporary repositories.
import "./test-git-env.mjs";
import { runTask } from "./engine.mjs";

const runId = "123e4567-e89b-12d3-a456-426614174000";
const newRunId = "123e4567-e89b-12d3-a456-426614174001";
const identity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };
const task = {
  id: "retry-task",
  title: "Retry",
  request: "Do work",
  input: {},
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("retryEnded archives the old record and creates a fresh run", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-"));
  const source = await mkdtemp(join(tmpdir(), "engine-retry-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  git(source, "init", "-q", "-b", "main");
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const old = {
    taskId: task.id,
    status: "needs-human",
    reasonKind: "question",
    sourceAssociation: { repo: "owner/repo", issue: 286 },
    runRepository: { status: "initialized" },
    startingCommit: git(source, "rev-parse", "main"),
    currentHead: git(source, "rev-parse", "main"),
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }],
    history: [],
    events2: "preserve",
  };
  old.events.push({ type: "task-ended" });
  const bytes = `${JSON.stringify(old, null, 2)}\n`;
  await writeFile(join(directory, `${task.id}.json`), bytes, { mode: 0o600 });
  assert.equal(
    await readFile(join(directory, `${task.id}.json`), "utf8"),
    bytes
  );
  const statePath = join(directory, `${task.id}.json`);
  const replacements = [];
  const rename = fs.promises.rename;
  const mock = t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === statePath) {
      const previous = await readFile(to, "utf8");
      if (previous === bytes)
        replacements.push(JSON.parse(await readFile(from, "utf8")));
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const state = await runTask(
    task,
    {
      async run(phase) {
        if (phase === "implementation") {
          const live = JSON.parse(
            await readFile(join(directory, `${task.id}.json`), "utf8")
          );
          assert.equal(live.status, "running");
          assert.notEqual(live.diagnosticsRunIds?.at(-1), runId);
          assert.equal(live.startingCommit, git(source, "rev-parse", "main"));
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
    }
  );
  const archive = await readFile(
    join(directory, "archive", task.id, `${runId}.json`),
    "utf8"
  );
  assert.equal(archive, bytes);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].status, "running");
  assert.equal(executionRun(replacements[0], task.id).runId, newRunId);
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
    createHash("sha256").update(archive).digest("hex")
  );
  assert.equal(state.retryOf.archivePath.startsWith("/"), false);
  assert.equal((await stat(join(directory, "archive"))).mode & 0o777, 0o700);
  assert.ok(
    state.events.some(
      (event) =>
        event.type === "retry" &&
        event.fromRunId === runId &&
        event.basis === "question"
    )
  );
  assert.equal(state.startingCommit, git(source, "rev-parse", "main"));
  assert.equal(
    JSON.parse(await readFile(join(directory, `${task.id}.json`), "utf8"))
      .status,
    "needs-human"
  );
});

test("refused retries preserve the live record and create no archive", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engine-retry-refusal-"));
  const source = await mkdtemp(join(tmpdir(), "engine-retry-refusal-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  git(source, "init", "-q", "-b", "main");
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const old = {
    taskId: task.id,
    status: "needs-human",
    reasonKind: "correction-exhausted",
    sourceAssociation: { repo: "owner/repo", issue: 286 },
    runRepository: { status: "initialized" },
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
      message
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
    JSON.stringify({ taskId: "other", status: "running" })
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
        /Retrying an ended run requires/
      );
      await assert.rejects(readFile(join(directory, "active-task.lock")), {
        code: "ENOENT",
      });
    }),
  ]);
});
