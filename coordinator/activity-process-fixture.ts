// Shared fixture for the two-process activity tests: a source checkout, a fixture HOME whose canonical directory is
// the fixture's, a file-backed fake label tracker and real coordinator child processes paused by
// file barriers. Not a test file; it holds no assertions.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForFile } from "./file-barrier.ts";
import { gitChildEnv } from "./git-env.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const child = new URL("./activity-process-child.mjs", import.meta.url).pathname;
export const LABEL = "agent:in-progress";

// A coordinator child process, paused at its file barriers until released.
interface Launched {
  done: Promise<{ code: number | null; stdout: string; stderr: string }>;
  crash: () => boolean;
  reached: (point: string) => Promise<unknown>;
  release: (point: string) => Promise<void>;
}

export interface ProcessFixture {
  root: string;
  shared: string;
  canonical: string;
  aliases: [string, string];
  source: string;
  codexHome: string;
  launch: (
    name: string,
    args: string[],
    options?: { barriers?: string[]; env?: Record<string, string> }
  ) => Launched;
  start: (
    name: string,
    issue: number,
    options?: { barriers?: string[]; stateDir?: string }
  ) => Launched;
  labels: () => Promise<string[]>;
  calls: () => Promise<string[]>;
}

export const git = (cwd: string, ...args: string[]) =>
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
  body: (fixture: ProcessFixture) => Promise<void>
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-procs-")));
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
    // An alias of the canonical directory through an ancestor symlink and a parent traversal.
    await symlink(home, join(root, "home-link"));
    const aliases: [string, string] = [
      join(
        root,
        "home-link",
        ".local",
        "share",
        "software-factory",
        "coordinator"
      ),
      join(canonical, "..", "coordinator"),
    ];
    const processes: ChildProcess[] = [];
    const launch: ProcessFixture["launch"] = (
      name,
      args,
      { barriers = [], env = {} } = {}
    ) => {
      const proc = spawn(process.execPath, [child, ...args], {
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
      const done = new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve) =>
        proc.on("close", (code) => resolve({ code, stdout, stderr }))
      );
      processes.push(proc);
      return {
        done,
        // Ends the process where it stands, as a crash would: its lease and saved record stay behind.
        crash: () => proc.kill("SIGKILL"),
        reached: (point: string) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point: string) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    const start: ProcessFixture["start"] = (
      name,
      issue,
      { barriers = [], stateDir } = {}
    ) =>
      launch(
        name,
        [
          "run",
          "--issue",
          String(issue),
          "--repo",
          source,
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          codexHome,
          ...(stateDir ? ["--state-dir", stateDir] : []),
        ],
        { barriers }
      );
    try {
      await body({
        root,
        shared,
        canonical,
        aliases,
        source,
        codexHome,
        launch,
        start,
        labels: async () =>
          JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
