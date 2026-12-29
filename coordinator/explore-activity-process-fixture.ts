// Shared fixture of the two-process Explore activity tests: a source checkout, a fixture HOME whose canonical directory
// is the fixture's (and an alias of it through a symlinked HOME), a file-backed fake label tracker and real Explore and
// engine coordinator child processes paused by deterministic file barriers. No live model, GitHub or sleeps. Not a
// test file. Its `git`, and the tests' `exists` and `LABEL`, are the two-process activity fixture's.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentDigest } from "./abandon.ts";
import { waitForFile } from "./file-barrier.ts";
import { fields, list, text, type Fields } from "./shape-parsers.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

/** How a child process ended and what it printed. */
interface Ended {
  code: number | null;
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

/** The saved Explore record, as far as the tests read it. */
export interface ExploreRecord {
  taskId: string;
  finalEndedAt: unknown;
  terminationReason: unknown;
  events: Fields[];
}

export interface ExploreProcessFixture {
  root: string;
  canonical: string;
  alias: string;
  explore: (
    name: string,
    issue: number,
    options?: {
      barriers?: string[];
      stateDir?: string;
      /** Replaces the label synchronization budget. */
      budgetMs?: number;
      /** The label add never settles. */
      stallLabelAdd?: boolean;
    },
  ) => Started;
  publish: (name: string, runId: string, issue?: number) => Started;
  abandon: (name: string, taskId: string) => Promise<Started>;
  engine: (name: string, issue: number) => Started;
  labels: () => Promise<string[]>;
  calls: () => Promise<string[]>;
  exploreRecord: (directory?: string) => Promise<ExploreRecord>;
}

// A saved Explore record's text, checked as far as the tests read it.
function parseExploreRecord(raw: string): ExploreRecord {
  const record = fields(JSON.parse(raw), "the Explore record");
  return {
    taskId: text(record.taskId, "taskId"),
    finalEndedAt: record.finalEndedAt,
    terminationReason: record.terminationReason,
    events: list(record.events, "events", fields),
  };
}

const exploreChild = fileURLToPath(
  new URL("./explore-activity-child.ts", import.meta.url),
);
const engineChild = fileURLToPath(
  new URL("./activity-process-child.ts", import.meta.url),
);

export async function withFixture(
  body: (fixture: ExploreProcessFixture) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-expl-procs-")),
  );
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
    await writeFile(join(shared, "comments.json"), "[]");
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator",
    );
    await mkdir(canonical, { recursive: true });
    await symlink(home, join(root, "home-link"));
    const alias = join(
      root,
      "home-link",
      ".local",
      "share",
      "software-factory",
      "coordinator",
    );
    const processes: ChildProcess[] = [];
    const spawnChild = (
      script: string,
      name: string,
      args: string[],
      barriers: string[],
      env: Record<string, string> = {},
    ): Started => {
      const proc = spawn(process.execPath, [script, ...args], {
        env: {
          ...process.env,
          HOME: home,
          ACTIVITY_SHARED: shared,
          ACTIVITY_NAME: name,
          ACTIVITY_BARRIERS: barriers.join(","),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const done = new Promise<Ended>((resolve) =>
        proc.on("close", (code) => resolve({ code, stdout, stderr })),
      );
      processes.push(proc);
      return {
        proc,
        done,
        reached: (point) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    const explore: ExploreProcessFixture["explore"] = (
      name,
      issue,
      { barriers = [], stateDir, budgetMs, stallLabelAdd } = {},
    ) =>
      spawnChild(
        exploreChild,
        name,
        [
          "explore",
          ...["--repo", source, "--issue", String(issue)],
          ...["--runner", "sandcastle", "--model", "m"],
          ...["--codex-home", codexHome],
          ...(stateDir ? ["--state-dir", stateDir] : []),
        ],
        barriers,
        {
          ...(budgetMs ? { ACTIVITY_BUDGET_MS: String(budgetMs) } : {}),
          ...(stallLabelAdd ? { ACTIVITY_STALL_ADD: "1" } : {}),
        },
      );
    const publish: ExploreProcessFixture["publish"] = (
      name,
      runId,
      issue = 9,
    ) =>
      spawnChild(
        exploreChild,
        name,
        [
          "publish",
          ...["--repo", source, "--issue", String(issue)],
          ...["--run-id", runId],
        ],
        [],
      );
    // The operator's explicit local abandonment, naming the digest `status` would show and the Explore run id.
    const abandon: ExploreProcessFixture["abandon"] = async (name, taskId) => {
      const raw = await readFile(join(canonical, `${taskId}.json`), "utf8");
      return spawnChild(
        exploreChild,
        name,
        [
          "abandon",
          ...["--task-id", taskId],
          ...["--reason", "coordinator crashed; inspected and stopped"],
          ...["--evidence", "operator-notes/2026-11-15"],
          "--attest-stopped",
          ...["--expected-digest", contentDigest(raw)],
          ...["--expected-run-id", taskId],
        ],
        [],
      );
    };
    const engine: ExploreProcessFixture["engine"] = (name, issue) =>
      spawnChild(
        engineChild,
        name,
        [
          "run",
          ...["--issue", String(issue), "--repo", source],
          ...["--runner", "sandcastle", "--model", "m"],
          ...["--codex-home", codexHome],
        ],
        [],
      );
    try {
      await body({
        root,
        canonical,
        alias,
        explore,
        publish,
        abandon,
        engine,
        labels: async () =>
          list(
            JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
            "labels",
            text,
          ),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
        exploreRecord: async (directory = canonical) => {
          const names = (await readdir(directory)).filter((item) =>
            /^explore-.*\.json$/u.test(item),
          );
          const [name] = names;
          assert.ok(name, `no Explore record in ${directory}`);
          return parseExploreRecord(
            await readFile(join(directory, name), "utf8"),
          );
        },
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
