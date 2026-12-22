// The end-of-run removal of a successfully finished Explore run, through `finalizeExplore`: its dependency output and
// cache go under the lease, as `prune --dry-run` names them. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { acquireLease, releaseLease } from "./lease.ts";
import { removeEntry } from "./prune-storage.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";
import { finalizeExplore } from "./explore.ts";

const finished = {
  kind: "explore",
  status: undefined,
  investigationOutcome: "complete",
  terminationReason: "normal",
  publication: { status: "published" },
};

const addExplore = (
  state: PruneState,
  task: string,
  record: Record<string, unknown> = {},
) =>
  addRun(state, {
    task,
    worktree: true,
    record: { ...finished, runId: task, ...record },
  });

async function finalize(
  state: PruneState,
  id: string,
  run: Awaited<ReturnType<typeof addExplore>>,
  {
    failRemoval,
    onInterrupt = () => {},
    observeRemoval = () => {},
  }: {
    failRemoval?: string;
    onInterrupt?: () => void;
    observeRemoval?: () => void;
  } = {},
) {
  const lock = await acquireLease(state.stateDirectory, id);
  const explore = JSON.parse(JSON.stringify(run.record)) as Record<
    string,
    unknown
  >;
  const removed: string[] = [];
  const leaseHeld: boolean[] = [];
  const stderr: string[] = [];
  const original = console.error;
  console.error = (line: string) => stderr.push(line);
  try {
    await finalizeExplore({
      state: explore,
      progress: { runner: { close() {} } },
      lease: lock,
      statePath: run.recordPath,
      activity: { accept: async () => {}, finalize: async () => {} },
      saveRecord: async (path: string, contents: string) =>
        writeFile(path, contents),
      evidenceDirectory: join(run.runDirectory, "explore-evidence"),
      deadline: setTimeout(() => {}, 0),
      onInterrupt,
      directory: state.stateDirectory,
      id,
      removeRunOutput: async (path: string) => {
        observeRemoval();
        leaseHeld.push(await exists(lock.path));
        if (path === failRemoval) throw new Error("injected failure");
        removed.push(path);
        await removeEntry(path);
      },
    } as never);
  } finally {
    console.error = original;
  }
  const leaseAfter = await exists(lock.path);
  await releaseLease(lock, id);
  return { removed, leaseHeld, stderr, leaseAfter, explore };
}

test("finalizing a finished Explore run removes what prune --dry-run names, under the lease", () =>
  withPruneState(async (state) => {
    const run = await addExplore(state, "explore-f", {
      finalEndedAt: "2026-12-21T10:00:00.000Z",
    });
    const cache = await addCache(state, "explore-f");
    const dry = (await prune(state, ["--dry-run"])).out
      .filter((line) => line.startsWith("  "))
      .map((line) => line.trim())
      .sort();
    assert.notEqual(dry.length, 0);
    const result = await finalize(state, "explore-f", run);
    assert.deepEqual([...result.removed].sort(), dry);
    assert.ok(result.leaseHeld.length > 0 && result.leaseHeld.every(Boolean));
    assert.equal(result.leaseAfter, true);
    assert.equal(await exists(cache), false);
    assert.equal(await exists(join(run.repository, ".venv")), false);
  }));

test("finalizing an Explore run that did not end normally removes nothing", () =>
  withPruneState(async (state) => {
    const run = await addExplore(state, "explore-d", {
      terminationReason: "deadline",
    });
    const cache = await addCache(state, "explore-d");
    const result = await finalize(state, "explore-d", run);
    assert.deepEqual(result.removed, []);
    assert.ok(await exists(cache));
  }));

test("a failing removal at the end of an Explore run is one stderr line and changes nothing else", () =>
  withPruneState(async (state) => {
    const run = await addExplore(state, "explore-x");
    const cache = await addCache(state, "explore-x");
    const failing = join(run.repository, "node_modules");
    const result = await finalize(state, "explore-x", run, {
      failRemoval: failing,
    });
    assert.equal(result.stderr.length, 1);
    assert.ok(result.stderr[0]!.includes(failing));
    assert.equal(result.leaseAfter, true);
    assert.ok(await exists(cache));
    assert.equal(result.explore.terminationReason, "normal");
  }));

test("an interrupt signal during the end-of-run removal is still handled, not left to kill the process", () =>
  withPruneState(async (state) => {
    const run = await addExplore(state, "explore-s", {
      finalEndedAt: "2026-12-21T10:00:00.000Z",
    });
    await addCache(state, "explore-s");
    const onInterrupt = () => {};
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);
    const during: boolean[] = [];
    const result = await finalize(state, "explore-s", run, {
      onInterrupt,
      observeRemoval: () =>
        during.push(
          process.listeners("SIGINT").includes(onInterrupt) &&
            process.listeners("SIGTERM").includes(onInterrupt),
        ),
    });
    assert.ok(result.removed.length > 0);
    assert.ok(during.length > 0 && during.every(Boolean));
    assert.equal(process.listeners("SIGINT").includes(onInterrupt), false);
    assert.equal(process.listeners("SIGTERM").includes(onInterrupt), false);
  }));
