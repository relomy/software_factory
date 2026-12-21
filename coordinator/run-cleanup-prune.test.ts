/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// The automatic removal of a published run's dependency output: `cleanUpRun` selects and removes through the code
// `prune` uses. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cleanUpRun } from "./run-cleanup.ts";
import { acquireLease } from "./lease.ts";
import { parseSavedRun } from "./saved-run-validation.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState, RunFixture } from "./prune-fixture.ts";

interface Trial {
  events: string[];
  removed: string[];
  stderr: string[];
  leaseHeldAtRemoval: boolean[];
}

/** Every entry under `root` with its mtime, and for a file its size and sha256, so a changed byte or timestamp shows. */
async function byteSnapshot(root: string, prefix = ""): Promise<string[]> {
  const lines: string[] = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const relative = join(prefix, name);
    const stats = await lstat(join(root, relative));
    if (stats.isDirectory()) {
      lines.push(`${relative} dir ${stats.mtimeMs}`);
      lines.push(...(await byteSnapshot(root, relative)));
    } else if (stats.isFile()) {
      const hash = createHash("sha256")
        .update(await readFile(join(root, relative)))
        .digest("hex");
      lines.push(`${relative} file ${stats.size} ${stats.mtimeMs} ${hash}`);
    } else lines.push(`${relative} other ${stats.mtimeMs}`);
  }
  return lines;
}

async function endRun(
  state: PruneState,
  run: RunFixture,
  task: string,
  {
    closeFails = false,
    failRemoval,
  }: { closeFails?: boolean; failRemoval?: string } = {},
) {
  const trial: Trial = {
    events: [],
    removed: [],
    stderr: [],
    leaseHeldAtRemoval: [],
  };
  const lock = await acquireLease(state.stateDirectory, task);
  const originalError = console.error;
  console.error = (line: string) => trial.stderr.push(line);
  let thrown: unknown;
  try {
    await cleanUpRun({
      phaseRunner: {
        close() {
          trial.events.push("close");
          if (closeFails) throw new Error("close unconfirmed");
        },
      },
      lock,
      state: parseSavedRun(run.record, { taskId: task, origin: "loaded" }),
      statePath: run.recordPath,
      activity: undefined,
      task: { id: task },
      stateDirectory: state.stateDirectory,
      options: {
        observer: {
          flush() {
            trial.events.push("flush");
          },
        },
      },
      removeRunOutput: async (path: string) => {
        trial.events.push("remove");
        trial.leaseHeldAtRemoval.push(await exists(lock.path));
        if (path === failRemoval) throw new Error("injected failure");
        trial.removed.push(path);
        const { removeEntry } = await import("./prune-storage.ts");
        await removeEntry(path);
      },
      observe() {},
      observationIdentity: () => ({}),
    });
  } catch (error) {
    thrown = error;
  } finally {
    console.error = originalError;
  }
  trial.events.push((await exists(lock.path)) ? "lease-kept" : "lease-gone");
  return { trial, thrown };
}

test("a run that ends published loses its dependency directories and cache, and keeps everything else", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      worktree: true,
      tracked: { "dist/tracked.js": "tracked\n" },
    });
    const cache = await addCache(state, "alpha");
    await mkdir(join(run.runDirectory, "diagnostics"), { recursive: true });
    await writeFile(join(run.runDirectory, "diagnostics", "log.txt"), "d\n");
    const keepBefore = await snapshot(run.runDirectory, "");
    const gitBefore = await byteSnapshot(join(run.repository, ".git"));
    assert.notEqual(gitBefore.length, 0);
    const keptNames = (lines: string[]) =>
      lines.filter((line) => !/(node_modules|\.venv)/u.test(line));
    const { trial, thrown } = await endRun(state, run, "alpha");
    assert.equal(thrown, undefined);
    for (const path of [
      join(run.repository, "node_modules"),
      join(run.repository, ".venv"),
      join(run.worktree!, "node_modules"),
      join(run.worktree!, ".venv"),
      cache,
    ])
      assert.equal(await exists(path), false, path);
    assert.ok(await exists(join(run.repository, ".git")));
    assert.ok(await exists(run.recordPath));
    assert.ok(await exists(join(run.runDirectory, "diagnostics", "log.txt")));
    assert.ok(await exists(join(run.repository, "dist", "tracked.js")));
    const after = await snapshot(run.runDirectory, "");
    assert.deepEqual(keptNames(after), keptNames(keepBefore));
    assert.deepEqual(
      await byteSnapshot(join(run.repository, ".git")),
      gitBefore,
    );
    assert.deepEqual(trial.stderr, []);
  }));

for (const status of ["needs-human", "checks-failed", "failed"])
  test(`a run that ends ${status} keeps every dependency directory and its cache`, () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "alpha", status });
      const cache = await addCache(state, "alpha");
      const before = await snapshot(state.stateDirectory);
      const { trial } = await endRun(state, run, "alpha");
      assert.deepEqual(trial.removed, []);
      assert.ok(await exists(cache));
      assert.deepEqual(
        (await snapshot(state.stateDirectory)).filter(
          (line) => !line.includes("active-task.lock"),
        ),
        before,
      );
    }));

test("a human-review run without a publication keeps every dependency directory and its cache", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      record: { publication: undefined },
    });
    const cache = await addCache(state, "alpha");
    const { trial } = await endRun(state, run, "alpha");
    assert.deepEqual(trial.removed, []);
    assert.ok(await exists(cache));
    assert.ok(await exists(join(run.repository, "node_modules")));
  }));

test("the removal runs after the execution is closed and before the lease is released", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    await addCache(state, "alpha");
    const { trial } = await endRun(state, run, "alpha");
    const firstRemoval = trial.events.indexOf("remove");
    assert.ok(trial.events.indexOf("close") < firstRemoval);
    assert.ok(firstRemoval < trial.events.indexOf("lease-gone"));
    assert.ok(trial.leaseHeldAtRemoval.length > 0);
    assert.ok(trial.leaseHeldAtRemoval.every(Boolean));
  }));

test("nothing is removed when closing the execution throws", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const cache = await addCache(state, "alpha");
    const { trial, thrown } = await endRun(state, run, "alpha", {
      closeFails: true,
    });
    assert.match(String(thrown), /close unconfirmed/u);
    assert.deepEqual(trial.removed, []);
    assert.ok(await exists(cache));
    assert.ok(await exists(join(run.repository, "node_modules")));
  }));

test("the trigger removes exactly the paths a prune dry run lists", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha", worktree: true });
    await addCache(state, "alpha");
    const dry = await prune(state, ["--dry-run"]);
    const listed = dry.out
      .filter((line) => line.startsWith("  /"))
      .map((line) => line.trim());
    const { trial } = await endRun(state, run, "alpha");
    assert.ok(listed.length > 0);
    assert.deepEqual([...trial.removed].sort(), [...listed].sort());
  }));

test("a failed removal is logged with its path and changes nothing else", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const cache = await addCache(state, "alpha");
    const failing = join(run.repository, "node_modules");
    const { trial, thrown } = await endRun(state, run, "alpha", {
      failRemoval: failing,
    });
    assert.equal(thrown, undefined);
    assert.equal(trial.stderr.length, 1);
    assert.ok(trial.stderr[0]!.includes(failing));
    assert.ok(trial.stderr[0]!.includes("injected failure"));
    assert.ok(trial.events.includes("flush"));
    assert.ok(trial.events.includes("lease-gone"));
    // The pair goes together: a failed dependency removal keeps the cache.
    assert.ok(await exists(cache));
  }));

test("the cache and dependency directories stay while another record of the task can resume", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const cache = await addCache(state, "alpha");
    await addRun(state, {
      task: "alpha",
      directory: "alpha-earlier",
      archivedAs: "earlier",
      status: "checks-failed",
    });
    const { trial } = await endRun(state, run, "alpha");
    assert.deepEqual(trial.removed, []);
    assert.ok(await exists(cache));
    assert.ok(await exists(join(run.repository, "node_modules")));
  }));

test("the cache and dependency directories stay while another run of the task is held back by prune's own rule", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const cache = await addCache(state, "alpha");
    // A published run of the same task that prune skips as dirty: no record of it can resume, so `cacheHold` passes,
    // but `prune` holds the task's cache and its other runs while a run of the task is skipped.
    const earlier = await addRun(state, {
      task: "alpha",
      directory: "alpha-earlier",
      archivedAs: "earlier",
    });
    await writeFile(join(earlier.repository, "stray.txt"), "dirty\n");
    const dry = await prune(state, ["--dry-run"]);
    assert.ok(!dry.out.some((line) => line.startsWith("  /")));
    const { trial } = await endRun(state, run, "alpha");
    assert.deepEqual(trial.removed, []);
    assert.ok(await exists(cache));
    assert.ok(await exists(join(run.repository, "node_modules")));
  }));
