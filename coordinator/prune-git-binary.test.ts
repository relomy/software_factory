/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which git `prune` starts: the binary behind Apple's launcher when the launcher is the first `git` on `PATH` and names a
// binary that works, and otherwise the `git` on `PATH`. Either way it selects, removes and reports the same. Two
// stand-ins around the host's git log their calls: one for the launcher and one in the folder it names (the binary).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { clock, file, FLAG, oldRun } from "./prune-checkouts-fixture.ts";
import { addRun, exists, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";
import { loadRecords } from "./prune-records.ts";
import { pruneFinishedRun } from "./prune.ts";
import type { PruneDependencies } from "./prune.ts";

const hostGitPath = execFileSync("/bin/sh", ["-c", "command -v git"], {
  encoding: "utf8",
}).trim();

const script = (path: string, body: string) =>
  writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

interface StandIns {
  launcher: string;
  binary: string;
  /** The clock, and the launcher stand-in in the place of Apple's. */
  options: PruneDependencies;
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
  const launcherGit = join(launcher, "git");
  await script(
    launcherGit,
    `if [ "$*" = "--exec-path" ]; then echo "launcher $*" >> '${log}'; ${answer(folder)}; exit; fi\n${pass("launcher")}`,
  );
  const binary = join(folder, "git");
  await script(
    binary,
    `if [ "$*" = "--exec-path" ]; then echo "\${GIT_EXEC_PATH:-${folder}}"; exit; fi\n${pass("binary")}`,
  );
  const path = process.env.PATH;
  process.env.PATH = `${launcher}${delimiter}${path ?? ""}`;
  try {
    await body({
      launcher: launcherGit,
      binary,
      options: { ...clock, appleGit: launcherGit },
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
      await withLauncher(state, names, async ({ calls, options }) => {
        const dry = await prune(state, [...args, "--dry-run"], options);
        assert.deepEqual(dry.out, before.out);
        const dryCalls = await calls();
        assert.equal(dryCalls.filter((call) => call === LOOKUP).length, 1);
        assert.deepEqual(startedBy(dryCalls), new Set(["binary"]));

        const result = await prune(state, args, options);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        assert.deepEqual(startedBy(await calls()), new Set(["binary"]));
        assert.equal(await exists(file(clean, "node_modules")), false);
        assert.equal(await exists(file(clean, "README.md")), args.length === 0);
        assert.equal(await exists(file(dirty, "node_modules")), true);
        assert.equal(await exists(file(dirty, "left-over.txt")), true);
      });
    }));

interface Unusable {
  what: string;
  answer?: (folder: string) => string;
  /** Puts something else in the place of the binary. */
  replace?: (binary: string) => Promise<void>;
  /** The lookup waits out its time limit, so it is done once: the dry run is left out. */
  slow?: boolean;
}
const UNUSABLE: Unusable[] = [
  { what: "a lookup that fails", answer: () => "exit 1" },
  { what: "a lookup that names nothing", answer: () => "echo" },
  {
    what: "a lookup that names a relative folder",
    answer: () => "echo exec-path",
  },
  {
    what: "a lookup that names a folder without git",
    answer: (folder) => `echo '${folder}/none'`,
  },
  {
    what: "a lookup that does not answer",
    answer: () => "exec sleep 60",
    slow: true,
  },
  {
    what: "a directory in the place of the binary",
    replace: async (binary) => {
      await mkdir(binary);
    },
  },
  {
    what: "a binary that is not a program",
    replace: (binary) => writeFile(binary, "garbage\n", { mode: 0o755 }),
  },
  {
    what: "a binary that always crashes",
    replace: (binary) => script(binary, "kill -ABRT $$"),
  },
  {
    what: "a binary that names another folder",
    replace: (binary) => script(binary, "echo /elsewhere"),
  },
];
for (const { what, answer = names, replace, slow } of UNUSABLE)
  test(`${what} leaves prune on the git on PATH`, () =>
    withPruneState(async (state) => {
      const { clean, dirty } = await twoRuns(state);
      const before = await prune(state, [FLAG, "--dry-run"], clock);
      await withLauncher(state, answer, async ({ binary, calls, options }) => {
        if (replace) {
          await rm(binary);
          await replace(binary);
        }
        const limited = { ...options, gitTimeoutMs: 5000 };
        if (!slow) {
          const dry = await prune(state, [FLAG, "--dry-run"], limited);
          assert.deepEqual(dry.out, before.out);
          await calls();
        }
        const result = await prune(state, [FLAG], limited);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        const made = await calls();
        assert.equal(made.filter((call) => call === LOOKUP).length, 1);
        assert.deepEqual(startedBy(made), new Set(["launcher"]));
        assert.equal(await exists(file(clean, "node_modules")), false);
        assert.equal(await exists(file(dirty, "node_modules")), true);
      });
    }));

test("a git before the launcher on PATH is the one prune starts, with the settings it adds", () =>
  withPruneState(async (state) => {
    const { clean, dirty } = await twoRuns(state);
    // Hides the dirty run's work from a git that is not started through the wrapper.
    git(dirty.repository, "config", "status.showUntrackedFiles", "no");
    await withLauncher(state, names, async ({ launcher, calls, options }) => {
      const wrapper = join(state.stateDirectory, "wrapper");
      await mkdir(wrapper);
      await script(
        join(wrapper, "git"),
        `exec '${launcher}' -c status.showUntrackedFiles=normal "$@"`,
      );
      // `withLauncher` puts the old PATH back.
      process.env.PATH = `${wrapper}${delimiter}${process.env.PATH ?? ""}`;
      const result = await prune(state, [], options);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.equal(await exists(file(dirty, "node_modules")), true);
      assert.equal(await exists(file(clean, "node_modules")), false);
      const made = await calls();
      assert.deepEqual(startedBy(made), new Set(["launcher"]));
      assert.equal(made.includes(LOOKUP), false);
    });
  }));

test("a git before the launcher is found through a link and .. as the system finds it", () =>
  withPruneState(async (state) => {
    const { clean, dirty } = await twoRuns(state);
    git(dirty.repository, "config", "status.showUntrackedFiles", "no");
    await withLauncher(state, names, async ({ launcher, calls, options }) => {
      // `cur` links to `store/v2`, so the system reads `tools/cur/../bin` as `store/bin`, not `tools/bin`.
      const store = join(state.stateDirectory, "store");
      const tools = join(state.stateDirectory, "tools");
      for (const folder of [join(store, "v2"), join(store, "bin"), tools])
        await mkdir(folder, { recursive: true });
      await symlink(join(store, "v2"), join(tools, "cur"));
      await script(
        join(store, "bin", "git"),
        `exec '${launcher}' -c status.showUntrackedFiles=normal "$@"`,
      );
      process.env.PATH = `${tools}/cur/../bin${delimiter}${process.env.PATH ?? ""}`;
      const result = await prune(state, [], options);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.equal(await exists(file(dirty, "node_modules")), true);
      assert.equal(await exists(file(clean, "node_modules")), false);
      assert.equal((await calls()).includes(LOOKUP), false);
    });
  }));

test("a relative PATH entry before the launcher leaves prune on the git on PATH", () =>
  withPruneState(async (state) => {
    await twoRuns(state);
    await withLauncher(state, names, async ({ calls, options }) => {
      // Which git this entry holds depends on the folder each call runs in.
      process.env.PATH = `tools${delimiter}${process.env.PATH ?? ""}`;
      const result = await prune(state, [], options);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.deepEqual(startedBy(await calls()), new Set(["launcher"]));
    });
  }));

test("a binary that vanishes part-way only makes prune keep more", () =>
  withPruneState(async (state) => {
    const first = await oldRun(state, "a", { directories: ["node_modules"] });
    const second = await oldRun(state, "b", { directories: ["node_modules"] });
    await withLauncher(state, names, async ({ binary, calls, options }) => {
      await prune(state, ["--dry-run"], options);
      const half = Math.floor((await calls()).length / 2);
      const whole = await readFile(binary, "utf8");
      const left = join(state.stateDirectory, "git-stand-ins", "left");
      await writeFile(left, "");
      // The call past the half finds the binary gone.
      await script(
        binary,
        whole.replace(
          "\nexec ",
          `\necho >> '${left}'\n[ $(wc -l < '${left}') -lt ${half} ] || rm "$0"\nexec `,
        ),
      );
      const result = await prune(state, [], options);
      assert.equal(await exists(binary), false);
      assert.deepEqual(startedBy(await calls()), new Set(["binary"]));
      assert.match(result.text, /\/b skipped: .*ENOENT/u);
      assert.equal(await exists(file(first, "node_modules")), false);
      assert.equal(await exists(file(second, "node_modules")), true);
    });
  }));

test("an inherited GIT_EXEC_PATH does not choose the binary", () =>
  withPruneState(async (state) => {
    await twoRuns(state);
    const inherited = process.env.GIT_EXEC_PATH;
    await withLauncher(
      state,
      (folder) => `echo "\${GIT_EXEC_PATH:-${folder}}"`,
      async ({ calls, options }) => {
        const foreign = join(state.stateDirectory, "foreign");
        await mkdir(foreign);
        await script(join(foreign, "git"), "exit 1");
        process.env.GIT_EXEC_PATH = foreign;
        try {
          const result = await prune(state, [], options);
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
      await withLauncher(state, answer, async ({ options }) => {
        const limited = { ...options, gitTimeoutMs: 500 };
        const result = await prune(state, [FLAG], limited);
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

// The end-of-run cleanup of the task, from its saved record; returns what it logged.
async function finishRun({ stateDirectory }: PruneState, taskId: string) {
  const { saved } = await loadRecords(stateDirectory);
  const state = saved.find((item) => item.taskId === taskId)?.record;
  assert.ok(state);
  const lines: string[] = [];
  await pruneFinishedRun({
    stateDirectory,
    taskId,
    state,
    stderr: (line) => lines.push(line),
  });
  return lines;
}

test("the time limit of a prune does not hold for an end-of-run cleanup after it", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    // No git call ends within a millisecond, so this prune keeps the run.
    await prune(state, [], { gitTimeoutMs: 1 });
    assert.equal(await exists(file(run, "node_modules")), true);
    assert.deepEqual(await finishRun(state, "done"), []);
    assert.equal(await exists(file(run, "node_modules")), false);
  }));

test("the end-of-run cleanup starts the git on PATH, after a prune in the same process too", () =>
  withPruneState(async (state) => {
    await oldRun(state, "old", { directories: ["node_modules"] });
    await withLauncher(state, names, async ({ binary, calls, options }) => {
      await prune(state, [], options);
      await calls();
      // Its folder can go while a coordinator lives, as an update of the Command Line Tools does.
      await rm(binary);
      const run = await addRun(state, { task: "done" });
      await calls();
      assert.deepEqual(await finishRun(state, "done"), []);
      const made = await calls();
      assert.deepEqual(startedBy(made), new Set(["launcher"]));
      assert.equal(made.includes(LOOKUP), false);
      assert.equal(await exists(file(run, "node_modules")), false);
    });
  }));
