import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.ts";
import type { RunRepositoryMetadata } from "./run-repository.ts";
import type { PhaseRunner, RunTaskOptions } from "./run-task-types.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// The scratch source checkout, the run state directory and the recorded run repository a test starts from.
interface RunEnvironment {
  stateDirectory: string;
  source: string;
  startingCommit: string;
  metadata: RunRepositoryMetadata;
}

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

export async function withEnvironment(
  body: (environment: RunEnvironment) => Promise<void>,
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-run-repo-"));
  const source = await mkdtemp(join(tmpdir(), "factory-run-repo-source-"));
  try {
    createScratchRepo(source);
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
    } as RunRepositoryMetadata;
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

export const read = async (stateDirectory: string) =>
  JSON.parse(
    await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
  ) as Record<string, unknown>;

// A run that reached checks-failed in its independent repository, and the options that resume it.
export async function savedFailedRun({
  stateDirectory,
  source,
  metadata,
}: RunEnvironment) {
  const runOptions = {
    coordinatorIdentity,
    startFromMain: { repositoryPath: source },
    async initializeRunRepository({
      record,
    }: {
      record: (metadata: RunRepositoryMetadata) => Promise<unknown>;
    }) {
      await record(metadata);
      return metadata;
    },
  };
  const aborted = new AbortController();
  const state = await runTask(
    task,
    {
      async run(
        phase: string,
        context: { recordTaskWorkspace(path: string): Promise<unknown> },
      ) {
        if (phase === "implementation") {
          await context.recordTaskWorkspace("/run/repository/workspace");
          return { result: "implemented", head: editedHead };
        }
        aborted.abort();
        return { result: "failed", findings: ["lint"] };
      },
    },
    stateDirectory,
    { ...runOptions, signal: aborted.signal },
  );
  assert.equal(state.status, "checks-failed");
  return join(stateDirectory, `${task.id}.json`);
}

// The saved run of savedFailedRun, rewritten as the interrupted shape under test.
export async function interruptedRun(
  environment: RunEnvironment,
  edit: (saved: Record<string, unknown>) => void = () => {},
) {
  const path = await savedFailedRun(environment);
  const saved = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  saved.status = "running";
  saved.currentPhase = "review";
  delete saved.finishedAt;
  edit(saved);
  await writeFile(path, JSON.stringify(saved));
  return { path, saved };
}

export const resumeInterrupted = (
  environment: RunEnvironment,
  runner: PhaseRunner,
  extra?: RunTaskOptions,
) =>
  runTask(
    { ...task, input: { head: environment.startingCommit } },
    runner,
    environment.stateDirectory,
    { coordinatorIdentity, resumeChecks: true, ...extra },
  );
