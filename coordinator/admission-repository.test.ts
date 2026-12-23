import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertCanonicalAdmission } from "./activity.ts";

async function withState(
  records: Record<string, unknown>,
  body: (stateDirectory: string) => Promise<void>,
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-admission-"));
  try {
    for (const [name, record] of Object.entries(records))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Seed records in order.
      await writeFile(
        join(stateDirectory, `${name}.json`),
        typeof record === "string" ? record : JSON.stringify(record),
      );
    await body(stateDirectory);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const running = (taskId: string, repo?: string) => ({
  taskId,
  status: "running",
  history: [],
  ...(repo ? { sourceAssociation: { repo, issue: 1 } } : {}),
});
const admit = (stateDirectory: string, repo: string) =>
  assertCanonicalAdmission({
    stateDirectory,
    selectedTaskId: "task-new",
    repo,
  });

test("a running record of another repository does not refuse a run", () =>
  withState({ "task-a": running("task-a", "o/a") }, async (dir) => {
    await admit(dir, "o/b");
    await assert.rejects(admit(dir, "o/a"), /task-a\.json/u);
    await assert.rejects(admit(dir, "O/A"), /task-a\.json/u);
  }));

test("an unresolved record with no readable repository refuses every repository", () =>
  withState({ "task-a": running("task-a") }, async (dir) => {
    await assert.rejects(admit(dir, "o/b"), /task-a\.json/u);
  }));

test("a corrupt, non-object or mismatched record refuses every run", async () => {
  for (const record of [
    "{ half",
    "[1]",
    { taskId: "other", status: "running", history: [] },
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
    await withState({ "task-a": record }, async (dir) => {
      await assert.rejects(admit(dir, "o/b"), /task-a\.json/u);
    });
});

test("a resolved record never refuses, whatever its repository", () =>
  withState(
    {
      "task-a": { ...running("task-a", "o/a"), status: "failed" },
      "explore-1": {
        taskId: "explore-1",
        kind: "explore",
        repo: "o/a",
        terminationReason: "normal",
        finalEndedAt: "2026-01-01T00:00:00.000Z",
      },
    },
    async (dir) => {
      await admit(dir, "o/a");
      await admit(dir, "o/b");
    },
  ));

test("an unresolved Explore record counts for its own repository, in any case", () =>
  withState(
    {
      "explore-1": {
        taskId: "explore-1",
        kind: "explore",
        repo: "Owner/Repo",
        terminationReason: null,
      },
    },
    async (dir) => {
      await admit(dir, "o/b");
      await assert.rejects(admit(dir, "owner/repo"), /explore-1\.json/u);
    },
  ));

test("review and update-branch records count for the pull request's repository", () =>
  withState(
    {
      "review-5": {
        ...running("review-5"),
        activityTarget: { repo: "o/a", number: 5, kind: "pull-request" },
      },
    },
    async (dir) => {
      await admit(dir, "o/b");
      await assert.rejects(admit(dir, "o/a"), /review-5\.json/u);
    },
  ));
