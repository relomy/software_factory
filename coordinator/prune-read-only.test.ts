/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Read-only directories inside a path selected for removal: `prune` and run-end cleanup give the owner access, then
// remove them; a symlink is unlinked and its target keeps its mode. Fixture state directories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import fsPromises, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addCache,
  addRun,
  exists,
  prune,
  withPruneState,
} from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

const clock = { now: () => new Date("2027-01-10T12:00:00.000Z") };

/** `root/a/b` as `0500` directories holding `0400` files; the paths to restore if a test fails midway. */
async function readOnlyTree(root: string) {
  const outer = join(root, "a");
  const inner = join(outer, "b");
  await mkdir(inner, { recursive: true });
  for (const file of [join(outer, "f"), join(inner, "g")]) {
    await writeFile(file, "x");
    await chmod(file, 0o400);
  }
  await chmod(inner, 0o500);
  await chmod(outer, 0o500);
  return [outer, inner];
}

async function restore(paths: string[]) {
  for (const path of paths) await chmod(path, 0o700).catch(() => undefined);
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

test("prune removes read-only directories and files inside a temp folder, a dependency directory and a task cache", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const cache = await addCache(state, "done");
    const agent = join(run.runDirectory, "tmp", "agent-1");
    const stuck = [
      ...(await readOnlyTree(agent)),
      ...(await readOnlyTree(join(run.repository, "node_modules"))),
      ...(await readOnlyTree(cache)),
    ];
    try {
      const result = await prune(state, [], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const path of [agent, join(run.repository, "node_modules"), cache])
        assert.equal(await exists(path), false, path);
    } finally {
      await restore(stuck);
    }
  }));

test("run-end cleanup removal empties a folder holding read-only directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const stuck = await readOnlyTree(folder);
  try {
    await removeEntry(folder);
    assert.equal(await exists(folder), false);
  } finally {
    await restore(stuck);
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink to a read-only directory outside the folder is unlinked and its target is left as it was", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const outside = join(root, "outside");
  await mkdir(folder);
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "keep\n");
  await chmod(outside, 0o500);
  await symlink(outside, join(folder, "link"));
  try {
    await removeEntry(folder);
    assert.equal(await exists(folder), false);
    assert.equal(await mode(outside), 0o500);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep\n");
  } finally {
    await restore([outside]);
    await rm(root, { recursive: true, force: true });
  }
});

test("a dry run leaves every mode as it was", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const stuck = await readOnlyTree(join(run.runDirectory, "tmp", "agent-1"));
    try {
      const result = await prune(state, ["--dry-run"], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const path of stuck) assert.equal(await mode(path), 0o500);
    } finally {
      await restore(stuck);
    }
  }));

test("a removal that still fails is reported as partly pruned and the other runs still prune", () =>
  withPruneState(async (state) => {
    const bad = await addRun(state, { task: "bad" });
    const good = await addRun(state, { task: "good" });
    // The selected directory's own parent is outside the selection, so it is never opened up.
    await chmod(bad.repository, 0o500);
    try {
      const result = await prune(state);
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.errorText, "");
      assert.match(
        result.text,
        new RegExp(`${bad.runDirectory} partly pruned`, "u"),
      );
      assert.equal(await mode(bad.repository), 0o500);
      assert.equal(await exists(join(good.repository, "node_modules")), false);
    } finally {
      await restore([bad.repository]);
    }
  }));

test("a directory whose emptying fails is put back to the mode it had", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const stuck = await readOnlyTree(folder);
  const [outer = "", inner = ""] = stuck;
  const folderMode = await mode(folder);
  const { unlink } = fsPromises;
  // A removal that cannot be made to fail by mode alone: the owner can always open the directory up.
  fsPromises.unlink = async (path) => {
    if (String(path) === join(inner, "g")) throw new Error("EBUSY injected");
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(removeEntry(folder), /EBUSY injected/u);
    assert.equal(await mode(inner), 0o500);
    assert.equal(await mode(outer), 0o500);
    assert.equal(await mode(folder), folderMode);
  } finally {
    fsPromises.unlink = unlink;
    syncBuiltinESMExports();
    await restore([...stuck, folder]);
    await rm(root, { recursive: true, force: true });
  }
});

test("a dry run still estimates a tree holding a directory with no permissions", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const locked = join(run.repository, "node_modules", "locked");
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "f"), "x");
    await chmod(locked, 0);
    try {
      const result = await prune(state, ["--dry-run"], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.equal(await mode(locked), 0);
    } finally {
      await restore([locked]);
    }
  }));
