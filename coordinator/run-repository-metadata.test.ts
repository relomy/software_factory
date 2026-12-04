// The recorded metadata check of `reopenRunRepository` and `reconcileRunRepository`: a saved record missing a field
// they read, or holding a non-string one, is refused by name before any Git call, with its storage retained.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitChildEnv } from "./git-env.ts";
import {
  initializeRunRepository,
  reconcileRunRepository,
  reopenRunRepository,
  type RunRepositoryMetadata,
} from "./run-repository.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const recorded = {
  version: 1,
  status: "initialized",
  repositoryPath: "/nonexistent/run/repository",
  startingCommit: "a".repeat(40),
  currentHead: "a".repeat(40),
  taskRef: "refs/heads/factory/issue-8",
};

// A Git that records each call and never runs one.
function spyGit() {
  const calls: string[][] = [];
  const git = (cwd: string, ...args: string[]) => {
    calls.push([cwd, ...args]);
    throw new Error("fixture git refused");
  };
  return { calls, git };
}

const checks = {
  reopen: (metadata: unknown, git: ReturnType<typeof spyGit>["git"]) =>
    reopenRunRepository(metadata, { git }),
  reconcile: (metadata: unknown, git: ReturnType<typeof spyGit>["git"]) =>
    reconcileRunRepository(metadata, { git }),
};

const malformed: [string, unknown, string][] = [
  ...["repositoryPath", "startingCommit", "currentHead", "taskRef"].flatMap(
    (field): [string, unknown, string][] => {
      const without = Object.fromEntries(
        Object.entries(recorded).filter(([key]) => key !== field)
      );
      return [
        [`missing ${field}`, without, field],
        [`non-string ${field}`, { ...recorded, [field]: 42 }, field],
      ];
    }
  ),
  [
    "non-string taskWorkspace",
    { ...recorded, taskWorkspace: ["/a"] },
    "taskWorkspace",
  ],
];

for (const [name, check] of Object.entries(checks)) {
  for (const [label, metadata, field] of malformed) {
    test(`${name} refuses metadata with a ${label} before any Git call`, () => {
      const { calls, git } = spyGit();
      assert.throws(() => check(metadata, git), {
        message: new RegExp(
          `^Run repository metadata is not valid: runRepository\\.${field} must be a string; storage retained$`,
          "u"
        ),
      });
      assert.deepEqual(calls, []);
    });
  }

  test(`${name} refuses metadata that is not an object before any Git call`, () => {
    const { calls, git } = spyGit();
    assert.throws(() => check("not a record", git), {
      message:
        "Run repository metadata is not valid: runRepository must be an object; storage retained",
    });
    assert.deepEqual(calls, []);
  });
}

// The control: the spy does see Git calls once the metadata is well formed.
test("reconcile reaches Git with well-formed metadata", () => {
  const { calls, git } = spyGit();
  assert.throws(() => reconcileRunRepository(recorded, { git }));
  assert.deepEqual(calls[0], [
    recorded.repositoryPath,
    "rev-parse",
    recorded.taskRef,
  ]);
});

test("initializeRunRepository returns the metadata object it recorded", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "factory-run-repo-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim();
  const source = createScratchRepo(join(root, "source"));
  await writeFile(join(source, "f.txt"), "one\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  const records: RunRepositoryMetadata[] = [];
  const returned = await initializeRunRepository({
    sourcePath: source,
    startingCommit: git(source, "rev-parse", "HEAD"),
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory/issue-8",
    directory: join(root, "runtime"),
    git,
    record: (metadata) => {
      records.push(metadata);
    },
  });
  assert.equal(records.length, 2);
  assert.equal(returned, records[1]);
  assert.equal(returned.status, "initialized");
});
