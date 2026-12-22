/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// A successfully finished Explore run loses its dependency output and cache, by `prune` and at the end of the run;
// every other Explore record keeps everything. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

const finished = {
  kind: "explore",
  runId: "explore",
  status: undefined,
  investigationOutcome: "complete",
  terminationReason: "normal",
  finalEndedAt: "2026-12-21T10:00:00.000Z",
  publication: { status: "published" },
};

const keptNames = (lines: string[]) =>
  lines.filter((line) => !/(node_modules|\.venv)/u.test(line));

async function addExplore(
  state: PruneState,
  task: string,
  record: Record<string, unknown> = {},
) {
  return addRun(state, {
    task,
    worktree: true,
    record: { ...finished, runId: task, ...record },
  });
}

test("prune selects and removes a finished Explore run, keeping everything else", () =>
  withPruneState(async (state) => {
    const run = await addExplore(state, "explore-a");
    const cache = await addCache(state, "explore-a");
    for (const kept of ["explore-evidence", "explore-drafts", "diagnostics"]) {
      await mkdir(join(run.runDirectory, kept), { recursive: true });
      await writeFile(join(run.runDirectory, kept, "f.txt"), `${kept}\n`);
    }
    const before = await snapshot(run.runDirectory);
    const dry = await prune(state, ["--dry-run"]);
    assert.match(dry.text, /runtime\/explore-a would prune/u);
    const real = await prune(state);
    assert.equal(real.exitCode, 0);
    for (const path of [
      join(run.repository, "node_modules"),
      join(run.repository, ".venv"),
      join(run.worktree!, "node_modules"),
      join(run.worktree!, ".venv"),
      cache,
    ])
      assert.equal(await exists(path), false, path);
    assert.deepEqual(
      keptNames(await snapshot(run.runDirectory)),
      keptNames(before),
    );
  }));

const keeps: [string, Record<string, unknown>, RegExp][] = [
  [
    "deadline",
    { terminationReason: "deadline" },
    /Explore run ended deadline/u,
  ],
  [
    "interrupted",
    { terminationReason: "interrupted" },
    /Explore run ended interrupted/u,
  ],
  [
    "model-refused",
    { terminationReason: "model-refused" },
    /Explore run ended model-refused/u,
  ],
  [
    "execution-failure",
    { terminationReason: "execution-failure" },
    /Explore run ended execution-failure/u,
  ],
  [
    "a *-failure",
    { terminationReason: "investigation-failure" },
    /Explore run ended investigation-failure/u,
  ],
  ["cleanupError", { cleanupError: "x" }, /Explore run has a cleanup error/u],
  [
    "repositoryError",
    { repositoryError: "x" },
    /Explore run has a repository error/u,
  ],
  ["error", { error: "x" }, /Explore run has an error/u],
  [
    "no finalEndedAt",
    { finalEndedAt: undefined },
    /Explore run has not finished/u,
  ],
  [
    "an unparsable finalEndedAt",
    { finalEndedAt: "nope" },
    /Explore run has not finished/u,
  ],
  [
    "unpublished",
    { publication: { status: "not-published" } },
    /Explore report is not published/u,
  ],
  [
    "failed publication",
    { publication: { status: "failed" } },
    /Explore report is not published/u,
  ],
];

for (const [name, record, reason] of keeps)
  test(`prune keeps an Explore run: ${name}`, () =>
    withPruneState(async (state) => {
      const run = await addExplore(state, "explore-k", record);
      const cache = await addCache(state, "explore-k");
      const before = await snapshot(state.stateDirectory);
      const result = await prune(state);
      assert.match(result.text, reason);
      assert.deepEqual(await snapshot(state.stateDirectory), before);
      assert.ok(await exists(join(run.repository, ".venv")));
      assert.ok(await exists(cache));
    }));

test("an inconclusive normal end is treated like a complete one", () =>
  withPruneState(async (state) => {
    await addExplore(state, "explore-i", {
      investigationOutcome: "inconclusive",
    });
    assert.match(
      (await prune(state, ["--dry-run"])).text,
      /runtime\/explore-i would prune/u,
    );
  }));

test("an Explore record does not weaken the cache hold of a running record of its task", () =>
  withPruneState(async (state) => {
    await addExplore(state, "shared");
    await addRun(state, {
      task: "shared",
      directory: "other",
      archivedAs: "r1",
      status: "running",
    });
    const cache = await addCache(state, "shared");
    const result = await prune(state);
    assert.match(result.text, /runtime\/shared skipped: cache held/u);
    assert.ok(await exists(cache));
  }));
