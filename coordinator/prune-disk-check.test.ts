/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What `prune` settles from the disk alone: a run with no dependency directory and no `cache/` or `inputs/` folder for its
// tasks has nothing to remove whatever git says of it, and was not judged clean. Fixture state directories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { inputsDirectoryOf } from "./run-storage-directory.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState, RunFixture, RunOptions } from "./prune-fixture.ts";

/** A published run with uncommitted work and no dependency directory. */
async function addDirtyRun(
  state: PruneState,
  options: Partial<RunOptions> & { task: string },
) {
  const run = await addRun(state, { directories: [], ...options });
  await writeFile(join(run.repository, "work.txt"), "work\n");
  return run;
}

test("a dirty run with nothing to remove is reported as that, and nothing changes", () =>
  withPruneState(async (state) => {
    await addDirtyRun(state, { task: "alpha", worktree: true });
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.match(result.text, /runtime\/alpha skipped: nothing to remove/u);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
  }));

/** Creates the task's inputs folder with an image, as a review being prepared does before it takes its lease. */
async function addInputs(state: PruneState, task: string) {
  const directory = inputsDirectoryOf(state.stateDirectory, task);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "image-1.png"), "png");
  return directory;
}

/** Saves a second record, of `task`, that names the run directory of `run`. */
const nameAgain = (state: PruneState, run: RunFixture, task: string) =>
  writeFile(
    join(state.stateDirectory, `${task}.json`),
    JSON.stringify({ ...run.record, taskId: task }),
  );

test("an inputs folder made while prune runs stays when the run was not judged clean", () =>
  withPruneState(async (state) => {
    const alpha = await addDirtyRun(state, { task: "alpha" });
    await nameAgain(state, alpha, "beta");
    // A clean run of the same task does not release the folder either.
    const other = await addRun(state, {
      task: "alpha",
      directory: "alpha-2",
      archivedAs: "11111111-1111-4111-8111-111111111111",
    });
    const made: string[] = [];
    const result = await prune(state, [], {
      // Read once the runs are selected, before anything is removed.
      statfs: async () => {
        if (made.length === 0)
          made.push(
            await addInputs(state, "alpha"),
            await addInputs(state, "beta"),
          );
        return { bavail: 1, bsize: 1 };
      },
    });
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.match(result.text, /runtime\/alpha skipped: nothing to remove/u);
    assert.equal(await exists(join(other.repository, "node_modules")), false);
    assert.equal(made.length, 2);
    for (const path of made)
      assert.equal(await exists(join(path, "image-1.png")), true, result.text);
  }));

// Every git call in the run reads this fifo and waits for its writer, which first makes `directories`.
function makeDuringGit(run: RunFixture, directories: string[]) {
  const fifo = join(run.runDirectory, "fifo");
  execFileSync("mkfifo", [fifo]);
  git(run.repository, "config", "include.path", fifo);
  return startWriter(fifo, directories);
}

// The braces make the shell itself do the open that waits for a reader. Without them macOS `/bin/sh` forks a child to do
// it, and that child outlives a killed shell.
function startWriter(fifo: string, directories: string[]) {
  return spawn(
    "/bin/sh",
    [
      "-c",
      'fifo=$1; shift; while [ -p "$fifo" ]; do { mkdir -p "$@"; } > "$fifo"; done',
      "sh",
      fifo,
      ...directories,
    ],
    { stdio: "ignore" },
  );
}

async function stopWriter(writer: ChildProcess) {
  const ended = once(writer, "exit");
  writer.kill("SIGKILL");
  await ended;
}

test("killing the writer that waits for a git call leaves nothing waiting on its fifo", () =>
  withPruneState(async (state) => {
    const fifo = join(state.stateDirectory, "fifo");
    execFileSync("mkfifo", [fifo]);
    const writer = startWriter(fifo, [join(state.stateDirectory, "made")]);
    // Time to block in the open: nothing shows that it has without releasing it, short of `ps`.
    await setTimeout(500);
    await stopWriter(writer);
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      // End of file when nothing holds the fifo for writing; a survivor makes this throw EAGAIN.
      assert.equal(readSync(reader, Buffer.alloc(1)), 0);
    } finally {
      closeSync(reader);
    }
  }));

test("a cache made while prune selects runs stays, with the dependency directories of the task's other runs", () =>
  withPruneState(async (state) => {
    const alpha = await addDirtyRun(state, { task: "alpha" });
    await nameAgain(state, alpha, "beta");
    // Selected after `alpha`, by directory name.
    const other = await addRun(state, {
      task: "alpha",
      directory: "alpha-2",
      archivedAs: "11111111-1111-4111-8111-111111111111",
    });
    const caches = ["alpha", "beta"].map((task) =>
      join(state.stateDirectory, "cache", task),
    );
    const writer = makeDuringGit(other, caches);
    try {
      const result = await prune(state);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const path of caches)
        assert.equal(await exists(path), true, result.text);
      assert.equal(await exists(join(other.repository, "node_modules")), true);
      assert.match(
        result.text,
        /runtime\/alpha-2 skipped: cache held: .*runtime\/alpha skipped/u,
      );
      assert.match(result.text, /runtime\/alpha skipped: nothing to remove/u);
    } finally {
      await stopWriter(writer);
    }
  }));

// What makes the disk no answer: each dirty run is then judged by git, as ever, and keeps all it has.
const DOUBTS: [
  name: string,
  make: (state: PruneState, run: RunFixture) => Promise<unknown>,
][] = [
  [
    "a dependency directory in its worktree",
    (_, run) => {
      assert.ok(run.worktree);
      return mkdir(join(run.worktree, "node_modules"));
    },
  ],
  ["its task's cache", (state) => addCache(state, "alpha")],
  ["its task's inputs folder", (state) => addInputs(state, "alpha")],
  [
    "the cache of another task that names it",
    async (state, run) => {
      await nameAgain(state, run, "beta");
      await addCache(state, "beta");
    },
  ],
  [
    "no .git",
    (_, run) =>
      rename(join(run.repository, ".git"), join(run.repository, "moved")),
  ],
  [
    "a record of its task that holds the cache",
    (state) =>
      addRun(state, {
        task: "alpha",
        directory: "young",
        archivedAs: "11111111-1111-4111-8111-111111111111",
        status: "needs-human",
        record: { reasonKind: "question" },
      }),
  ],
];

for (const [name, make] of DOUBTS)
  test(`a dirty run is still judged by git with ${name}`, () =>
    withPruneState(async (state) => {
      const run = await addDirtyRun(state, { task: "alpha", worktree: true });
      await make(state, run);
      const before = await snapshot(state.stateDirectory);
      const result = await prune(state);
      assert.match(result.text, /runtime\/alpha skipped: dirty/u);
      assert.deepEqual(await snapshot(state.stateDirectory), before);
    }));

test("a dirty run is still judged by git with a folder that cannot be read", () =>
  withPruneState(async (state) => {
    const run = await addDirtyRun(state, { task: "alpha" });
    const closed = join(run.repository, "closed");
    await mkdir(closed);
    await chmod(closed, 0);
    try {
      const result = await prune(state);
      assert.match(result.text, /runtime\/alpha skipped: dirty/u);
    } finally {
      await chmod(closed, 0o700);
    }
  }));

test("a clean run whose only dependency entry is a link is still pruned", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha", directories: [] });
    const target = join(state.stateDirectory, "elsewhere");
    await mkdir(target);
    const link = join(run.repository, "node_modules");
    await symlink(target, link);
    const result = await prune(state);
    assert.match(result.text, /runtime\/alpha pruned/u);
    assert.equal(await exists(link), false);
    assert.equal(await exists(target), true);
  }));

test("a clean run whose only dependency directory is in a worktree beside the repository is still pruned", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha", directories: [] });
    const beside = join(run.runDirectory, "beside");
    git(run.repository, "worktree", "add", "-q", "--detach", beside, run.head);
    await mkdir(join(beside, "node_modules"));
    const result = await prune(state);
    assert.match(result.text, /runtime\/alpha pruned/u);
    assert.equal(await exists(join(beside, "node_modules")), false);
  }));

test("a dependency directory in a kept folder is no reason to ask git", () =>
  withPruneState(async (state) => {
    const run = await addDirtyRun(state, { task: "alpha" });
    await mkdir(join(run.runDirectory, "tmp", "left", "node_modules"), {
      recursive: true,
    });
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state);
    assert.match(result.text, /runtime\/alpha skipped: nothing to remove/u);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
  }));
