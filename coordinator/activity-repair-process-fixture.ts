// Shared fixture of the two-process repair tests: a source checkout, a fixture HOME whose canonical directory is the
// fixture's, a file-backed fake label tracker and real coordinator child processes paused by deterministic file
// barriers. No live model, GitHub or the real home directory. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentDigest } from "./abandon.mjs";
import { executionRun } from "./execution-run.ts";
import type { ExecutionRecord } from "./execution-run.ts";
import { waitForFile } from "./file-barrier.ts";
import { gitChildEnv } from "./git-env.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

/** How a child process ended and what it printed. */
interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** A coordinator child process, paused at its file barriers until released. */
interface Started {
  proc: ChildProcess;
  done: Promise<Ended>;
  reached: (point: string) => Promise<void>;
  release: (point: string) => Promise<void>;
}

/** The scenario of a child: the barriers it pauses at and the environment it adds (task, failing removal). */
interface StartOptions {
  barriers?: string[];
  env?: Record<string, string>;
}

/** A saved record, as far as the tests read it. */
interface SavedRecord {
  status: string;
  events: { basis?: string }[];
}

/** A coordinator command the fixture runs for a task, in a child process. */
type TaskCommand = (
  name: string,
  task: string,
  options?: StartOptions
) => Started;

export interface RepairProcessFixture {
  root: string;
  shared: string;
  canonical: string;
  source: string;
  start: (
    name: string,
    script: string,
    args: string[],
    options?: StartOptions
  ) => Started;
  engine: TaskCommand;
  resume: TaskCommand;
  repair: TaskCommand;
  abandon: (
    name: string,
    task: string,
    options?: StartOptions
  ) => Promise<Started>;
  labels: () => Promise<string[]>;
  setLabels: (labels: string[]) => Promise<void>;
  calls: () => Promise<string[]>;
  saved: (task: string) => Promise<SavedRecord>;
}

type ParseLabels = (text: string) => string[];
type ParseRecord = (text: string) => ExecutionRecord;
type ParseSaved = (text: string) => SavedRecord;

const repairChild = new URL("./activity-repair-child.mjs", import.meta.url)
  .pathname;
export const runChild = new URL("./activity-process-child.mjs", import.meta.url)
  .pathname;
export const LABEL = "agent:in-progress";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

export async function withFixture(
  body: (fixture: RepairProcessFixture) => Promise<void>
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-repair-procs-"))
  );
  const processes: ChildProcess[] = [];
  try {
    const source = createScratchRepo(join(root, "source"));
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const shared = join(root, "shared");
    await mkdir(shared);
    await writeFile(join(shared, "labels.json"), JSON.stringify(["bug"]));
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });

    // `script` is the child file, `args` its arguments; `env` adds the scenario (task, barriers, failing removal).
    const start: RepairProcessFixture["start"] = (
      name,
      script,
      args,
      { barriers = [], env = {} } = {}
    ) => {
      const activityStart = git(source, "rev-parse", "main");
      const proc = spawn(process.execPath, [script, ...args], {
        env: {
          ...process.env,
          HOME: home,
          ACTIVITY_SHARED: shared,
          ACTIVITY_NAME: name,
          ACTIVITY_BARRIERS: barriers.join(","),
          ACTIVITY_SOURCE: source,
          ACTIVITY_START: activityStart,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
      proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
      const done = new Promise<Ended>((resolve) =>
        proc.on("close", (code, signal) =>
          resolve({ code, signal, stdout, stderr })
        )
      );
      processes.push(proc);
      return {
        proc,
        done,
        reached: (point: string) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point: string) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    const engine: TaskCommand = (name, task, options = {}) =>
      start(name, repairChild, ["engine"], {
        ...options,
        env: { ACTIVITY_TASK: task, ...options.env },
      });
    const resume: TaskCommand = (name, task, options = {}) =>
      start(name, repairChild, ["resume"], {
        ...options,
        env: { ACTIVITY_TASK: task, ...options.env },
      });
    const repair: TaskCommand = (name, task, options = {}) =>
      start(name, repairChild, ["repair", "--task-id", task], options);
    // The operator's explicit local abandonment, naming the digest and run identity `status` would show.
    const abandon: RepairProcessFixture["abandon"] = async (
      name,
      task,
      options = {}
    ) => {
      const raw = await readFile(join(canonical, `${task}.json`), "utf8");
      const { runId } = executionRun((JSON.parse as ParseRecord)(raw), task);
      return start(
        name,
        repairChild,
        [
          "abandon",
          ...["--task-id", task],
          ...["--reason", "coordinator crashed; inspected and stopped"],
          ...["--evidence", "operator-notes/2026-11-15"],
          "--attest-stopped",
          ...["--expected-digest", contentDigest(raw)],
          ...(runId ? ["--expected-run-id", runId] : []),
        ],
        options
      );
    };
    try {
      await body({
        root,
        shared,
        canonical,
        source,
        start,
        engine,
        resume,
        repair,
        abandon,
        labels: async () =>
          (JSON.parse as ParseLabels)(
            await readFile(join(shared, "labels.json"), "utf8")
          ),
        setLabels: (labels) =>
          writeFile(join(shared, "labels.json"), JSON.stringify(labels)),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
        saved: async (task) =>
          (JSON.parse as ParseSaved)(
            await readFile(join(canonical, `${task}.json`), "utf8")
          ),
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export const STALE = { env: { ACTIVITY_FAIL_REMOVE: "1" } };

// An ended execution whose label removal failed: the stale-label case repair exists for.
export async function staleEnded(
  fixture: RepairProcessFixture,
  task = "task-a"
) {
  const ended = await fixture.engine(`ended-${task}`, task, STALE).done;
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal((await fixture.labels()).includes(LABEL), true);
}
