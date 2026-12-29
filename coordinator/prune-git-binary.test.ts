/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which git `prune` starts: the binary in the folder the `git` on `PATH` names, or that `git` itself when the lookup
// gives no usable one. Either way it selects, removes and reports the same. Two stand-ins around the host's git log
// their calls: one on `PATH` (the launcher) and one in the folder it names (the binary).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test from "node:test";
import { clock, file, FLAG, oldRun } from "./prune-checkouts-fixture.ts";
import { addRun, exists, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";
import { loadRecords } from "./prune-records.ts";
import { pruneFinishedRun } from "./prune.ts";

const hostGitPath = execFileSync("/bin/sh", ["-c", "command -v git"], {
  encoding: "utf8",
}).trim();

const script = (path: string, body: string) =>
  writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

interface StandIns {
  /** The folder the launcher names, holding the binary. */
  folder: string;
  binary: string;
  /** The logged calls since the last read, each as `launcher <args>` or `binary <args>`. */
  calls: () => Promise<string[]>;
}

/** Runs `body` with the launcher first on `PATH`; `answer` is the shell it runs for `git --exec-path`. */
async function withLauncher(
  state: PruneState,
  answer: (folder: string) => string,
  body: (standIns: StandIns) => Promise<void>,
) {
  const base = join(state.stateDirectory, "git-stand-ins");
  const launcher = join(base, "launcher");
  const folder = join(base, "exec-path");
  const log = join(base, "calls.log");
  await mkdir(launcher, { recursive: true });
  await mkdir(folder);
  await writeFile(log, "");
  const pass = (name: string) =>
    `echo "${name} $*" >> '${log}'\nexec '${hostGitPath}' "$@"`;
  await script(
    join(launcher, "git"),
    `if [ "$*" = "--exec-path" ]; then echo "launcher $*" >> '${log}'; ${answer(folder)}; exit; fi\n${pass("launcher")}`,
  );
  const binary = join(folder, "git");
  await script(binary, pass("binary"));
  const path = process.env.PATH;
  process.env.PATH = `${launcher}${delimiter}${path ?? ""}`;
  try {
    await body({
      folder,
      binary,
      calls: async () => {
        const text = await readFile(log, "utf8");
        await writeFile(log, "");
        return text.split("\n").filter((line) => line !== "");
      },
    });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
}

const names = (folder: string) => `echo '${folder}'`;
const LOOKUP = "launcher --exec-path";
const startedBy = (calls: string[]) =>
  new Set(calls.filter((call) => call !== LOOKUP).map((c) => c.split(" ")[0]));

// A run with dependency output, one with work that keeps it, and nothing the free-space line could vary with.
async function twoRuns(state: PruneState) {
  const clean = await oldRun(state, "clean", { directories: ["node_modules"] });
  const dirty = await oldRun(state, "dirty", { directories: ["node_modules"] });
  await writeFile(file(dirty, "left-over.txt"), "work\n");
  return { clean, dirty };
}

const report = (lines: string[]) =>
  lines.filter((line) => !line.startsWith("freed "));

for (const args of [[], [FLAG]])
  test(`prune ${args.join(" ")} asks once where git is, then starts that binary`, () =>
    withPruneState(async (state) => {
      const { clean, dirty } = await twoRuns(state);
      const before = await prune(state, [...args, "--dry-run"], clock);
      await withLauncher(state, names, async ({ calls }) => {
        const dry = await prune(state, [...args, "--dry-run"], clock);
        assert.deepEqual(dry.out, before.out);
        const dryCalls = await calls();
        assert.equal(dryCalls.filter((call) => call === LOOKUP).length, 1);
        assert.deepEqual(startedBy(dryCalls), new Set(["binary"]));

        const result = await prune(state, args, clock);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        assert.deepEqual(startedBy(await calls()), new Set(["binary"]));
        assert.equal(await exists(file(clean, "node_modules")), false);
        assert.equal(await exists(file(clean, "README.md")), args.length === 0);
        assert.equal(await exists(file(dirty, "node_modules")), true);
        assert.equal(await exists(file(dirty, "left-over.txt")), true);
      });
    }));

const UNUSABLE: [string, (folder: string) => string][] = [
  ["fails", () => "exit 1"],
  ["names nothing", () => "echo"],
  ["names a relative folder", () => "echo exec-path"],
  ["names a folder without git", (folder) => `echo '${folder}/none'`],
  ["does not answer", () => "exec sleep 60"],
];
for (const [what, answer] of UNUSABLE)
  test(`a lookup that ${what} leaves prune on the git on PATH`, () =>
    withPruneState(async (state) => {
      const { clean, dirty } = await twoRuns(state);
      const before = await prune(state, [FLAG, "--dry-run"], clock);
      await withLauncher(state, answer, async ({ calls }) => {
        const options = { ...clock, gitTimeoutMs: 5000 };
        const dry = await prune(state, [FLAG, "--dry-run"], options);
        assert.deepEqual(dry.out, before.out);
        const result = await prune(state, [FLAG], options);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        const made = await calls();
        assert.equal(made.filter((call) => call === LOOKUP).length, 2);
        assert.deepEqual(startedBy(made), new Set(["launcher"]));
        assert.equal(await exists(file(clean, "node_modules")), false);
        assert.equal(await exists(file(dirty, "node_modules")), true);
      });
    }));

test("an inherited GIT_EXEC_PATH does not choose the binary", () =>
  withPruneState(async (state) => {
    await twoRuns(state);
    const inherited = process.env.GIT_EXEC_PATH;
    await withLauncher(
      state,
      (folder) => `echo "\${GIT_EXEC_PATH:-${folder}}"`,
      async ({ calls }) => {
        const foreign = join(state.stateDirectory, "foreign");
        await mkdir(foreign);
        await script(join(foreign, "git"), "exit 1");
        process.env.GIT_EXEC_PATH = foreign;
        try {
          const result = await prune(state, [], clock);
          assert.equal(result.exitCode, 0, result.text + result.errorText);
          assert.deepEqual(startedBy(await calls()), new Set(["binary"]));
        } finally {
          if (inherited === undefined) delete process.env.GIT_EXEC_PATH;
          else process.env.GIT_EXEC_PATH = inherited;
        }
      },
    );
  }));

test("a git failure is reported as it is with the git on PATH", () =>
  withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    const fifo = join(run.runDirectory, "fifo");
    execFileSync("mkfifo", [fifo]);
    execFileSync("git", ["config", "include.path", fifo], {
      cwd: run.repository,
    });
    const reports: string[][] = [];
    for (const answer of [() => "exit 1", names]) {
      await withLauncher(state, answer, async () => {
        const options = { ...clock, gitTimeoutMs: 500 };
        const result = await prune(state, [FLAG], options);
        assert.match(result.text, /checkout kept: .*ETIMEDOUT/u);
        reports.push(report(result.out));
      });
      await rm(join(state.stateDirectory, "git-stand-ins"), {
        recursive: true,
      });
    }
    assert.deepEqual(reports[1], reports[0]);
    assert.equal(await exists(file(run, "node_modules")), true);
  }));

test("the end-of-run cleanup starts the git on PATH, after a prune in the same process too", () =>
  withPruneState(async (state) => {
    await oldRun(state, "old", { directories: ["node_modules"] });
    await withLauncher(state, names, async ({ binary, calls }) => {
      await prune(state, [], clock);
      await calls();
      // Its folder can go while a coordinator lives, as an update of the Command Line Tools does.
      await rm(binary);
      const run = await addRun(state, { task: "done" });
      await calls();
      const { saved } = await loadRecords(state.stateDirectory);
      const record = saved.find((item) => item.taskId === "done")?.record;
      assert.ok(record);
      const lines: string[] = [];
      await pruneFinishedRun({
        stateDirectory: state.stateDirectory,
        taskId: "done",
        state: record,
        stderr: (line) => lines.push(line),
      });
      assert.deepEqual(lines, []);
      const made = await calls();
      assert.deepEqual(startedBy(made), new Set(["launcher"]));
      assert.equal(made.includes(LOOKUP), false);
      assert.equal(await exists(file(run, "node_modules")), false);
    });
  }));
