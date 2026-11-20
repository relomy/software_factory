import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.mjs";
import { gitChildEnv } from "./git-env.mjs";

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const task = {
  id: "independent-task",
  title: "Independent request",
  request: "Implement the described behavior.",
  input: {},
};
export const editedHead = "4".repeat(40);

export const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

export async function withEnvironment(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-run-repo-"));
  const source = await mkdtemp(join(tmpdir(), "factory-run-repo-source-"));
  try {
    git(source, "init", "-q", "-b", "main");
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(join(source, "file.txt"), "one\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "one");
    const startingCommit = git(source, "rev-parse", "main");
    const metadata = {
      version: 1,
      repositoryPath: "/run/repository",
      sourcePath: source,
      startingCommit,
      currentHead: startingCommit,
      taskRef: "refs/heads/factory/independent-task",
      status: "initialized",
    };
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

export const read = async (stateDirectory) =>
  JSON.parse(await readFile(join(stateDirectory, `${task.id}.json`), "utf8"));

// A run that reached checks-failed in its independent repository, and the options that resume it.
export async function savedFailedRun({ stateDirectory, source, metadata }) {
  const runOptions = {
    coordinatorIdentity,
    startFromMain: { repositoryPath: source },
    async initializeRunRepository({ record }) {
      await record(metadata);
      return metadata;
    },
  };
  const aborted = new AbortController();
  const state = await runTask(
    task,
    {
      async run(phase, context) {
        if (phase === "implementation") {
          await context.recordTaskWorkspace("/run/repository/workspace");
          return { result: "implemented", head: editedHead };
        }
        aborted.abort();
        return { result: "failed", findings: ["lint"] };
      },
    },
    stateDirectory,
    { ...runOptions, signal: aborted.signal }
  );
  assert.equal(state.status, "checks-failed");
  return join(stateDirectory, `${task.id}.json`);
}

// The saved run of savedFailedRun, rewritten as the interrupted shape under test.
export async function interruptedRun(environment, edit = () => {}) {
  const path = await savedFailedRun(environment);
  const saved = JSON.parse(await readFile(path, "utf8"));
  saved.status = "running";
  saved.currentPhase = "review";
  delete saved.finishedAt;
  edit(saved);
  await writeFile(path, JSON.stringify(saved));
  return { path, saved };
}

export const resumeInterrupted = (environment, runner, extra) =>
  runTask(
    { ...task, input: { head: environment.startingCommit } },
    runner,
    environment.stateDirectory,
    { coordinatorIdentity, resumeChecks: true, ...extra }
  );
