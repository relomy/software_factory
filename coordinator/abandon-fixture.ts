// Shared fixture of the abandonment tests: a scratch source repository and state directory, an engine record stranded
// as a crash leaves it, and the operator input an abandonment takes. No runner, GitHub or model. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abandonExecution, contentDigest } from "./abandon.mjs";
import { runTask } from "./engine.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

/** The run repository metadata the stranded runs record. */
interface RunMetadata {
  version: number;
  repositoryPath: string;
  sourcePath: string;
  startingCommit: string;
  currentHead: string;
  taskRef: string;
  status: string;
}

/** A scratch source repository at its first commit, and an empty state directory. */
export interface Environment {
  stateDirectory: string;
  source: string;
  startingCommit: string;
  metadata: RunMetadata;
}

/** What the stranded runs read of the context `runTask` hands a phase runner. */
interface RunContext {
  recordTaskWorkspace(path: string): Promise<unknown>;
}

/** What a hook gate returns. */
type HookResult = Awaited<ReturnType<NonNullable<RunTaskOptions["hookGate"]>>>;

/** What `strandedRunningRun` reads of the record it captured. */
type ParseSnapshot = (text: string) => {
  status: string;
  history: { status: string }[];
};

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
const editedHead = "4".repeat(40);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export async function withEnvironment(
  body: (environment: Environment) => Promise<void>
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-abandon-"));
  const source = await mkdtemp(join(tmpdir(), "factory-abandon-source-"));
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
    };
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

export const statePathOf = (stateDirectory: string) =>
  join(stateDirectory, `${task.id}.json`);
export const lockPathOf = (stateDirectory: string) =>
  join(stateDirectory, "active-task.lock");

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

export const hookGate = async () =>
  ({ detected: false, evidence: [] as string[] }) as HookResult;

// A record exactly as a crash would strand it: the file as it was saved when the review phase started.
export async function strandedRunningRun({
  stateDirectory,
  source,
  startingCommit,
  metadata,
}: Environment) {
  const path = statePathOf(stateDirectory);
  let snapshot: string | undefined;
  await assert.rejects(
    runTask(
      task,
      {
        async run(phase: string, context: RunContext) {
          if (phase === "implementation") {
            await context.recordTaskWorkspace("/run/repository/workspace");
            return { result: "implemented", head: editedHead };
          }
          if (phase === "checks") return { result: "passed" };
          snapshot = await readFile(path, "utf8");
          throw new Error("simulated crash");
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: source },
        hookGate,
        async initializeRunRepository({ record }) {
          await record(metadata);
          return metadata;
        },
      }
    ),
    /simulated crash/u
  );
  await writeFile(path, snapshot!);
  assert.equal((JSON.parse as ParseSnapshot)(snapshot!).status, "running");
  assert.equal(
    (JSON.parse as ParseSnapshot)(snapshot!).history.at(-1)!.status,
    "started"
  );
  return { path, startingCommit };
}

export async function savedChecksFailedRun({
  stateDirectory,
  source,
  metadata,
}: Environment) {
  const aborted = new AbortController();
  const state = await runTask(
    task,
    {
      async run(phase: string, context: RunContext) {
        if (phase === "implementation") {
          await context.recordTaskWorkspace("/run/repository/workspace");
          return { result: "implemented", head: editedHead };
        }
        aborted.abort();
        return { result: "failed", findings: ["lint"] };
      },
    },
    stateDirectory,
    {
      coordinatorIdentity,
      startFromMain: { repositoryPath: source },
      signal: aborted.signal,
      async initializeRunRepository({ record }) {
        await record(metadata);
        return metadata;
      },
    }
  );
  assert.equal(state.status, "checks-failed");
  return statePathOf(stateDirectory);
}

export const operatorInput = (raw: string, extra = {}) => ({
  taskId: task.id,
  reason: "coordinator crashed; inspected and stopped",
  evidence: "operator-notes/2026-11-15",
  attestStopped: true,
  expectedDigest: contentDigest(raw),
  ...extra,
});

export async function abandon(stateDirectory: string, extra = {}) {
  const raw = await readFile(statePathOf(stateDirectory), "utf8");
  return abandonExecution({
    stateDirectory,
    ...operatorInput(raw),
    ...extra,
  });
}

export const withoutEvents = <Saved extends { events?: unknown }>({
  events: _events,
  ...rest
}: Saved) => rest;
