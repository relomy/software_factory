// What `prune` leaves alone inside a run directory: another worktree or repository, a checkout git cannot read as its
// own, and a worktree under a kept folder. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

// An unsuccessful run past the cutoff: selected by age, so uncommitted work does not skip it.
const addOldFailedRun = (
  state: PruneState,
  options: { worktree?: boolean; tracked?: Record<string, string> } = {},
) => addRun(state, { task: "old-failed", status: "failed", ...options });

const clock = { now: () => new Date("2027-01-10T12:00:00.000Z") };

async function write(path: string, contents: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
}

/** A repository of its own at `path`, with `file` committed in it. */
async function nestedRepository(path: string, file: string) {
  createScratchRepo(path);
  await write(join(path, file), "tracked\n");
  git(path, "add", "-A", "-f");
  git(path, "commit", "-q", "-m", "nested");
}

test("a worktree inside an ignored dist/ keeps its modified and untracked files", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      tracked: { "src/a.txt": "one\n" },
    });
    const inner = join(run.repository, "dist", "inner");
    git(run.repository, "worktree", "add", "-q", "--detach", inner, run.head);
    await write(join(inner, "src/a.txt"), "two\n");
    await write(join(inner, "untracked.txt"), "new\n");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(inner, "src/a.txt")), true);
    assert.equal(await exists(join(inner, "untracked.txt")), true);
    assert.match(result.text, /skipped: .*dist holds a git repository/u);
  }));

test("a worktree without its .git file skips the run: git would answer for the parent repository", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      worktree: true,
      tracked: { "dist/keep.js": "one\n" },
    });
    assert.ok(run.worktree);
    await write(join(run.worktree, "dist/keep.js"), "two\n");
    await rm(join(run.worktree, ".git"));
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.worktree, "dist/keep.js")), true);
    assert.match(result.text, /skipped: .*is not its own git checkout/u);
  }));

test("an unignored nested repository is not walked: its tracked dist/ stays", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const vendor = join(run.repository, "vendor");
    await nestedRepository(vendor, "dist/src.js");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(vendor, "dist/src.js")), true);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));

test("a dependency directory that holds a repository keeps the run's dependency directories and the task's cache", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const clone = join(run.repository, "node_modules", ".cache", "clone");
    await nestedRepository(clone, "a.js");
    const nested = join(run.repository, "node_modules", "pkg", "dist", "a.js");
    await write(nested, "built\n");
    const other = await addRun(state, {
      task: "old-failed",
      directory: "other",
      archivedAs: "99999999-9999-4999-8999-999999999999",
      status: "failed",
    });
    const cache = await addCache(state, "old-failed");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(clone, "a.js")), true);
    assert.equal(await exists(nested), true);
    assert.equal(await exists(join(run.repository, ".venv")), true);
    assert.equal(await exists(join(other.repository, "node_modules")), true);
    assert.equal(await exists(cache), true);
    assert.match(
      result.text,
      /skipped: .*node_modules holds a git repository/u,
    );
    assert.match(result.text, /other skipped: cache held/u);
  }));

test("a successful run with temp folders still says why its dependency directories stay", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    await nestedRepository(join(run.repository, "node_modules", "clone"), "a");
    await write(join(run.runDirectory, "tmp", "agent-1", "f"), "x");
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.runDirectory, "tmp", "agent-1")), false);
    assert.match(
      result.text,
      /done dependency directories skipped: .*node_modules holds a git repository/u,
    );
  }));

test("a run with temp folders and no dependency directory left says nothing about them", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done", directories: [] });
    await write(join(run.runDirectory, "tmp", "agent-1", "f"), "x");
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.runDirectory, "tmp", "agent-1")), false);
    assert.doesNotMatch(result.text, /dependency directories skipped/u);
  }));

test("a worktree whose .git file points at another repository skips the run", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      worktree: true,
      tracked: { "dist/keep.js": "one\n" },
    });
    assert.ok(run.worktree);
    const elsewhere = join(state.stateDirectory, "elsewhere");
    await nestedRepository(elsewhere, "a.js");
    await writeFile(
      join(run.worktree, ".git"),
      `gitdir: ${join(elsewhere, ".git")}\n`,
    );
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.worktree, "dist/keep.js")), true);
    assert.match(result.text, /skipped: .*is not its own git checkout/u);
  }));

// On a case-insensitive disk the two spellings are one directory; on a case-sensitive one the index names `Dist/` and
// the disk holds `dist/`, and it stays there too.
test("a dist/ that the index spells Dist/ counts as tracked", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      tracked: { "Dist/source.js": "one\n" },
    });
    await rename(join(run.repository, "Dist"), join(run.repository, "dist"));
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(run.repository, "dist/source.js")), true);
  }));

for (const [name, parent] of [
  ["walked", "vendor"],
  ["inside an ignored directory", "dist"],
] as const)
  test(`a repository whose .git is spelled .GIT, ${name}, keeps its files`, () =>
    withPruneState(async (state) => {
      const run = await addOldFailedRun(state);
      const nested = join(run.repository, parent);
      await nestedRepository(nested, "dist/src.js");
      await rename(join(nested, ".git"), join(nested, ".GIT"));
      await write(join(nested, "dist/uncommitted.js"), "new\n");
      await prune(state, [], clock);
      assert.equal(await exists(join(nested, "dist/uncommitted.js")), true);
    }));

test("a leftover worktree under tmp/ is passed over, not reported as a failed removal", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const leftover = join(run.runDirectory, "tmp", "leftover");
    git(
      run.repository,
      "worktree",
      "add",
      "-q",
      "--detach",
      leftover,
      run.head,
    );
    await write(join(leftover, "node_modules", "file.txt"), "kept\n");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(leftover, "node_modules")), true);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));
