import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize Git env scrubbing for this test's temporary repositories.
import "./test-git-env.ts";
import { runTask } from "./engine.ts";
import { issueTaskId } from "./issue-task.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const identity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };
const runId = "123e4567-e89b-12d3-a456-426614174000";
const newRunId = "123e4567-e89b-12d3-a456-426614174001";
const association = { repo: "owner/repo", issue: 7 };
const taskId = issueTaskId("owner-repo", 7);
const task = {
  id: taskId,
  title: "Issue",
  request: "Do work",
  input: { comments: [] },
};

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "assoc-recovery-"));
  const source = await mkdtemp(join(tmpdir(), "assoc-recovery-source-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  createScratchRepo(source);
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  return { directory, source, main: git(source, "rev-parse", "main") };
}

test("a new issue run saves its association before repository setup can fail", async (t) => {
  const { directory, source } = await scratch(t);
  await assert.rejects(
    runTask(
      task,
      { run: () => Promise.reject(new Error("no turn")) } as never,
      directory,
      {
        coordinatorIdentity: identity,
        startFromMain: { repositoryPath: source },
        activity: {
          canonicalDirectory: directory,
          source: association,
          createTracker: () => ({}),
        } as never,
        initializeRunRepository: () => {
          throw new Error("uv 0.14.0 is outside the constraint");
        },
      },
    ),
    /uv 0.14.0/,
  );
  const saved: Record<string, unknown> = JSON.parse(
    await readFile(join(directory, `${taskId}.json`), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual(saved.sourceAssociation, association);
  assert.equal(saved.activity, undefined, "first-turn activity stays deferred");
});

function legacyRecord(
  main: string,
  source: string,
  extra: Record<string, unknown> = {},
) {
  return {
    taskId,
    status: "checks-failed",
    failedStage: "setup",
    setupFailure: {
      command: "uv sync",
      exitCode: 1,
      timedOut: false,
      output: "",
      commit: main,
    },
    runRepository: {
      status: "initialized",
      sourcePath: realpathSync(source),
      taskRef: `refs/heads/factory/${taskId}`,
    },
    request: { title: "Issue", request: "Do work", comments: [] },
    startingCommit: main,
    currentHead: main,
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }, { type: "task-ended" }],
    history: [],
    ...extra,
  };
}
const retry = (directory: string, source: string, activity = association) =>
  runTask(
    task,
    {
      async run() {
        return { result: "question", questions: ["q"] };
      },
    },
    directory,
    {
      coordinatorIdentity: identity,
      startFromMain: { repositoryPath: source },
      retryEnded: true,
      diagnosticsRunId: newRunId,
      activity: {
        canonicalDirectory: directory,
        source: activity,
        createTracker: () => ({}),
      } as never,
    },
  );

test("an explicit retry archives a setup failure and recovers its association", async (t) => {
  const { directory, source, main } = await scratch(t);
  const statePath = join(directory, `${taskId}.json`);
  await writeFile(statePath, JSON.stringify(legacyRecord(main, source)), {
    mode: 0o600,
  });
  const state = await retry(directory, source);
  assert.deepEqual(state.sourceAssociation, association);
  assert.equal(state.startingCommit, main);
  assert.equal(state.runNumber, 2);
  assert.deepEqual(await readdir(join(directory, "archive", taskId)), [
    `${runId}.json`,
  ]);
  const archived: Record<string, unknown> = JSON.parse(
    await readFile(join(directory, "archive", taskId, `${runId}.json`), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(archived.sourceAssociation, undefined);
});

test("a retry that cannot verify identity leaves the record and dispatches nothing", async (t) => {
  const { directory, source, main } = await scratch(t);
  const statePath = join(directory, `${taskId}.json`);
  const bytes = JSON.stringify(
    legacyRecord(main, source, { taskId: issueTaskId("owner-repo", 8) }),
  );
  await writeFile(statePath, bytes, { mode: 0o600 });
  await assert.rejects(
    retry(directory, source),
    /identity could not be verified/,
  );
  assert.equal(await readFile(statePath, "utf8"), bytes);
  await assert.rejects(readdir(join(directory, "archive")), { code: "ENOENT" });
});
