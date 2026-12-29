/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What `prune` does with `inputs/<task id>/`, the images a run downloaded from its issue. Fixture state directories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { issueTaskId } from "./issue-task.ts";
import { inputsDirectoryOf } from "./run-storage-directory.ts";
import {
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

async function addInputs(state: PruneState, task: string, ageHours = 0) {
  const directory = inputsDirectoryOf(state.stateDirectory, task);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "image-1.png"), "png");
  const when = new Date(Date.now() - ageHours * 3_600_000);
  await utimes(directory, when, when);
  return directory;
}

test("removes the inputs folder of an ended review whose run directory it prunes", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "review-5-abc" });
    const inputs = await addInputs(state, "review-5-abc");
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(inputs), false);
    assert.ok(result.out.includes(`${inputs} pruned`), result.text);
  }));

test("removes the inputs folder of an ended run that has no dependency directory", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "review-5-abc", directories: [] });
    const inputs = await addInputs(state, "review-5-abc");
    assert.equal((await prune(state)).exitCode, 0);
    assert.equal(await exists(inputs), false);
  }));

test("keeps the inputs folder of a run prune skips, whatever the reason", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "active", status: "running" });
    await addRun(state, {
      task: "unpublished",
      record: { publication: undefined },
    });
    const kept = [
      await addInputs(state, "active", 100),
      await addInputs(state, "unpublished", 100),
    ];
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    for (const path of kept) assert.ok(await exists(path), path);
  }));

test("keeps the inputs folder while another run of the same task is skipped", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "alpha" });
    await addRun(state, {
      task: "alpha",
      directory: "alpha-2",
      archivedAs: "run-2",
      status: "running",
    });
    const inputs = await addInputs(state, "alpha");
    await prune(state);
    assert.ok(await exists(inputs));
  }));

test("keeps the inputs folder of an old failed issue run that loses its dependency directories", () =>
  withPruneState(async (state) => {
    const task = issueTaskId("owner-repo", 5);
    const run = await addRun(state, {
      task,
      status: "failed",
      directories: ["node_modules"],
      record: {
        finishedAt: "2026-12-01T10:00:00.000Z",
        sourceAssociation: { repo: "owner/repo", issue: 5 },
        publication: undefined,
      },
    });
    const inputs = await addInputs(state, task);
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
    assert.equal(await exists(join(inputs, "image-1.png")), true, result.text);
  }));

test("removes a folder with no record only when it is older than the time a starting run needs", () =>
  withPruneState(async (state) => {
    const fresh = await addInputs(state, "review-9-fresh", 0);
    const old = await addInputs(state, "review-9-old", 2);
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.ok(await exists(fresh));
    assert.equal(await exists(old), false);
    assert.match(result.text, /review-9-fresh skipped: .*may still be needed/u);
  }));

test("keeps an old folder whose task has a record that cannot be read", () =>
  withPruneState(async (state) => {
    await writeFile(join(state.stateDirectory, "broken.json"), "not json");
    const inputs = await addInputs(state, "broken", 100);
    await prune(state);
    assert.ok(await exists(inputs));
  }));

test("never follows a symlink under inputs/", () =>
  withPruneState(async (state) => {
    const outside = await mkdtemp(join(tmpdir(), "factory-prune-outside-"));
    try {
      await writeFile(join(outside, "secret.txt"), "keep");
      await addRun(state, { task: "linked" });
      await mkdir(join(state.stateDirectory, "inputs"), { recursive: true });
      await symlink(outside, join(state.stateDirectory, "inputs", "linked"));
      await symlink(outside, join(state.stateDirectory, "inputs", "orphan"));
      const old = new Date(Date.now() - 100 * 3_600_000);
      const inner = await addInputs(state, "inner", 100);
      await symlink(outside, join(inner, "link"));
      await utimes(inner, old, old);
      const result = await prune(state);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.ok(await exists(join(outside, "secret.txt")));
      assert.ok(await exists(join(state.stateDirectory, "inputs", "linked")));
      assert.ok(await exists(join(state.stateDirectory, "inputs", "orphan")));
      assert.equal(await exists(inner), false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }));

test("a dry run names the folders and removes nothing", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "review-5-abc" });
    const ended = await addInputs(state, "review-5-abc");
    const orphan = await addInputs(state, "review-6-old", 5);
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state, ["--dry-run"]);
    assert.equal(result.exitCode, 0);
    assert.ok(result.out.includes(`${ended} would prune`), result.text);
    assert.ok(result.out.includes(`${orphan} would prune`), result.text);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
  }));

test("never follows inputs/ itself when it is a symlink", () =>
  withPruneState(async (state) => {
    const outside = await mkdtemp(join(tmpdir(), "factory-prune-outside-"));
    try {
      const victim = join(outside, "victim");
      await mkdir(victim);
      await writeFile(join(victim, "image-1.png"), "keep");
      const old = new Date(Date.now() - 100 * 3_600_000);
      await utimes(victim, old, old);
      await symlink(outside, join(state.stateDirectory, "inputs"));
      const result = await prune(state);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.ok(await exists(join(victim, "image-1.png")));
      assert.match(result.text, /inputs skipped: not a folder/u);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }));

test("reports an inputs/ it cannot read and still finishes the run", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "alpha" });
    const root = join(state.stateDirectory, "inputs");
    await mkdir(root, { recursive: true });
    await chmod(root, 0o000);
    try {
      const result = await prune(state);
      assert.doesNotMatch(result.errorText, /Prune failed/u);
      assert.match(result.text, /inputs skipped: error: .*EACCES/u);
      assert.match(result.text, /runs: total 1, pruned 1/u);
    } finally {
      await chmod(root, 0o700);
    }
  }));

test("removes a folder with no record whose modification time is far in the future", () =>
  withPruneState(async (state) => {
    const skewed = await addInputs(state, "review-9-skewed", -100);
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(skewed), false);
  }));
