import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize Git env scrubbing for this test's temporary repositories.
import "./test-git-env.ts";
import { runTask } from "./engine.ts";
import { issueTaskId } from "./issue-task.ts";
import { savedSetupFailure } from "./setup-failure-fixture.ts";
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
  const fixtures = await mkdtemp(join(tmpdir(), "assoc-recovery-fixtures-"));
  t.after(async () => {
    await rm(fixtures, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });
  createScratchRepo(source);
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  return {
    directory,
    source,
    fixtures,
    main: git(source, "rev-parse", "main"),
  };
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

// The record a real setup failure saves, rewritten as the older writer saved it (no source association), and its
// run's diagnostics id.
async function legacyRecord(
  fixtures: string,
  source: string,
  extra: Record<string, unknown> = {},
) {
  const saved = await savedSetupFailure({
    root: fixtures,
    source,
    repo: association.repo,
    issue: association.issue,
    diagnosticsRunId: runId,
  });
  assert.equal(saved.taskId, taskId);
  return { ...saved.record, ...extra };
}
const retry = (
  directory: string,
  source: string,
  activity = association,
  onRun: () => void = () => {},
) =>
  runTask(
    task,
    {
      async run() {
        onRun();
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
  const { directory, source, fixtures, main } = await scratch(t);
  const statePath = join(directory, `${taskId}.json`);
  await writeFile(
    statePath,
    JSON.stringify(await legacyRecord(fixtures, source)),
    {
      mode: 0o600,
    },
  );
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
  const { directory, source, fixtures } = await scratch(t);
  const statePath = join(directory, `${taskId}.json`);
  const bytes = JSON.stringify(
    await legacyRecord(fixtures, source, {
      taskId: issueTaskId("owner-repo", 8),
    }),
  );
  await writeFile(statePath, bytes, { mode: 0o600 });
  await assert.rejects(
    retry(directory, source),
    /identity could not be verified/,
  );
  assert.equal(await readFile(statePath, "utf8"), bytes);
  await assert.rejects(readdir(join(directory, "archive")), { code: "ENOENT" });
});

const refusedCases: Array<[string, Record<string, unknown>, RegExp]> = [
  ["unconfirmed cleanup", { cleanupError: "x" }, /termination is unconfirmed/],
  [
    "publication activity",
    { publication: {} },
    /source changes or publication activity/,
  ],
  ["an exhausted retry cap", { runNumber: 3 }, /limited to 3 total runs/],
  [
    "another terminal outcome",
    {
      status: "needs-human",
      reasonKind: "question",
      failedStage: undefined,
      setupFailure: undefined,
    },
    /saved source association/,
  ],
];
for (const [name, extra, message] of refusedCases)
  test(`a retry refused for ${name} leaves the record and dispatches nothing`, async (t) => {
    const { directory, source, fixtures } = await scratch(t);
    const statePath = join(directory, `${taskId}.json`);
    const bytes = JSON.stringify(await legacyRecord(fixtures, source, extra));
    await writeFile(statePath, bytes, { mode: 0o600 });
    let dispatched = 0;
    await assert.rejects(
      retry(directory, source, association, () => dispatched++),
      message,
    );
    assert.equal(await readFile(statePath, "utf8"), bytes);
    assert.equal(dispatched, 0);
    await assert.rejects(readdir(join(directory, "archive")), {
      code: "ENOENT",
    });
  });

test("a Review that fails before its first turn does not save its source issue as its target", async (t) => {
  const { directory, source } = await scratch(t);
  const reviewTask = { ...task, id: "review-pr-5" };
  await assert.rejects(
    runTask(
      reviewTask,
      { run: () => Promise.reject(new Error("no turn")) } as never,
      directory,
      {
        coordinatorIdentity: identity,
        startFromMain: { repositoryPath: source },
        activity: {
          canonicalDirectory: directory,
          source: association,
          review: true,
          target: { repo: "owner/repo", number: 5, kind: "pull-request" },
          createTracker: () => ({}),
        } as never,
        initializeRunRepository: () => {
          throw new Error("setup failed");
        },
      },
    ),
    /setup failed/,
  );
  const saved: Record<string, unknown> = JSON.parse(
    await readFile(join(directory, "review-pr-5.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(saved.sourceAssociation, undefined);
  assert.equal(saved.activityTarget, undefined);
});
