// Shared fixture of the abandonment process tests: a real second process that holds the lease at a barrier the test
// releases, and the `abandon` command run as a separate process. No runner, GitHub or model. Not a test file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { contentDigest } from "./abandon.mjs";
import type { savedRecord } from "./abandon-record-fixtures.ts";
import type { Fields } from "./shape-parsers.ts";

/** How the holder process ended. */
interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** What the holder process reads of its configuration: an engine run's task, an Explore stage, or an abandonment. */
interface HolderConfiguration {
  stateDirectory?: string;
  taskId?: string;
  at?: string;
  reason?: string;
  evidence?: string;
  attestStopped?: boolean;
  expectedDigest?: string;
  failSave?: boolean;
}

/** A saved record as the tests read it. */
type ParseRecord = (text: string) => ReturnType<typeof savedRecord>;

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const holderScript = fileURLToPath(
  new URL("./fixtures/barrier-process.mjs", import.meta.url)
);
export const taskId = "barrier-task";

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

export async function temporaryDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "factory-abandon-process-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// A real second process that holds the lease and waits at a barrier the test releases explicitly.
export function startHolder(
  t: TestContext,
  mode: string,
  configuration: HolderConfiguration
) {
  const child = spawn(
    process.execPath,
    [holderScript, mode, JSON.stringify(configuration)],
    { stdio: ["pipe", "pipe", "inherit"] }
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const exited = new Promise<Exit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal }))
  );
  t.after(() => child.kill("SIGKILL"));
  return {
    exited,
    async line(): Promise<string | undefined> {
      const { value } = await lines.next();
      return value;
    },
    async untilReady() {
      const seen: string[] = [];
      for (;;) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        const value = await this.line();
        if (value === undefined)
          assert.fail(`holder ended before its barrier: ${seen.join(" | ")}`);
        if (value === "ready") return seen;
        seen.push(value);
      }
    },
    send: (line: string) => child.stdin.write(`${line}\n`),
  };
}

export const abandonCommand = (
  stateDirectory: string,
  id: string,
  raw: string,
  extra: string[] = []
) =>
  spawnSync(
    process.execPath,
    [
      cli,
      "abandon",
      "--state-dir",
      stateDirectory,
      "--task-id",
      id,
      "--reason",
      "operator inspected and stopped the work",
      "--evidence",
      "notes/2026-11-15",
      "--attest-stopped",
      "--expected-digest",
      contentDigest(raw),
      ...extra,
    ],
    { encoding: "utf8" }
  );

export const record = (directory: string, id = taskId) =>
  join(directory, `${id}.json`);
export const lock = (directory: string) => join(directory, "active-task.lock");
export const read = async (directory: string, id?: string) =>
  (JSON.parse as ParseRecord)(await readFile(record(directory, id), "utf8"));
export const abandonedEvents = (state: { events: Fields[] }) =>
  state.events.filter((event) => event.type === "operator-abandoned");

export async function finishedEngineRecord(directory: string) {
  await writeFile(
    record(directory),
    JSON.stringify({
      taskId,
      status: "triage",
      currentPhase: "finished",
      finishedAt: "2026-11-15T00:00:00Z",
      events: [],
      history: [],
    })
  );
}
