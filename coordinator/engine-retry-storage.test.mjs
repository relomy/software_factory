// oxlint-disable-next-line import/no-unassigned-import -- Scrub inherited Git settings for temporary repositories.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import {
  initializeRunRepository,
  reopenRunRepository,
} from "./run-repository.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const identity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };
const runIds = [
  "123e4567-e89b-42d3-a456-426614174101",
  "123e4567-e89b-42d3-a456-426614174102",
];

test("retry leaves the ended run repository and its commits fetchable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "engine-retry-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const stateDirectory = join(root, "state");
  await mkdir(source);
  git(source, "init", "-q", "-b", "main");
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await writeFile(join(source, "file"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "main");
  const task = {
    id: "retry-storage",
    title: "Retry",
    request: "Do work",
    input: { comments: ["old"] },
  };
  const activity = {
    source: { repo: "owner/repo", issue: 1 },
    skipReason: "fixture",
  };
  const init = (runId) => (request) =>
    initializeRunRepository({
      sourcePath: source,
      startingCommit: request.startingCommit,
      runId,
      taskId: task.id,
      taskRef: `refs/heads/factory/${task.id}`,
      directory: join(root, runId),
      git,
      record: request.record,
    });
  const first = await runTask(
    task,
    {
      async run(phase, context) {
        if (phase === "implementation") {
          const repo = context.runRepository.repositoryPath;
          await writeFile(join(repo, "file"), "run one\n");
          git(repo, "add", "file");
          git(repo, "commit", "-q", "-m", "run one");
          git(
            repo,
            "update-ref",
            `refs/heads/factory/${task.id}`,
            git(repo, "rev-parse", "HEAD")
          );
          return {
            result: "question",
            questions: ["Need a decision"],
            head: git(repo, "rev-parse", "HEAD"),
          };
        }
        throw new Error(`Unexpected phase ${phase}`);
      },
    },
    stateDirectory,
    {
      coordinatorIdentity: identity,
      startFromMain: { repositoryPath: source },
      activity,
      diagnosticsRunId: runIds[0],
      initializeRunRepository: init(runIds[0]),
    }
  );
  const old = first.runRepository;
  const oldPath = old.repositoryPath;
  const taskRefBefore = git(oldPath, "rev-parse", old.taskRef);
  const recordedHeadBefore = old.currentHead;
  const headBefore = git(oldPath, "rev-parse", "HEAD");
  const refsBefore = git(oldPath, "for-each-ref");
  const retry = await runTask(
    { ...task, input: { comments: ["new"] } },
    {
      async run(phase) {
        if (phase === "implementation")
          return { result: "question", questions: ["Still need a decision"] };
        throw new Error(`Unexpected phase ${phase}`);
      },
    },
    stateDirectory,
    {
      coordinatorIdentity: identity,
      startFromMain: { repositoryPath: source },
      activity,
      retryEnded: true,
      diagnosticsRunId: runIds[1],
      initializeRunRepository: init(runIds[1]),
    }
  );
  assert.notEqual(retry.runRepository.repositoryPath, oldPath);
  assert.equal(git(oldPath, "rev-parse", old.taskRef), taskRefBefore);
  assert.equal(git(oldPath, "rev-parse", "HEAD"), headBefore);
  assert.equal(git(oldPath, "for-each-ref"), refsBefore);
  const scratch = join(root, "scratch");
  git(root, "init", "-q", "--bare", scratch);
  git(scratch, "fetch", oldPath, headBefore);
  assert.equal(git(scratch, "show", `${headBefore}:file`), "run one");
  assert.equal(headBefore, recordedHeadBefore);
  assert.equal(
    reopenRunRepository(old, { git }).currentHead,
    recordedHeadBefore
  );
  assert.equal(
    (
      await readFile(
        join(stateDirectory, "archive", task.id, `${runIds[0]}.json`),
        "utf8"
      )
    ).includes(headBefore),
    true
  );
});
