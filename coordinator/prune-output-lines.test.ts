/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// `prune` and run-end cleanup write line-based output that can reach a GitHub Actions log, and an agent chooses the
// directory names in it: a line break in a name must not start a new line. Fixture state directories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { addRun, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState, RunFixture } from "./prune-fixture.ts";
import { loadRecords } from "./prune-records.ts";
import { pruneFinishedRun } from "./prune.ts";

// Permission bits are not enforced for root, so a test that needs a refusal cannot run as it.
const NOT_ROOT = { skip: process.getuid?.() === 0 && "root is never refused" };

const BREAKS = [
  ["a newline", "\n"],
  ["a carriage return", "\r"],
] as const;

/** A `node_modules` directory that cannot be listed, under a name that holds a line break. */
async function lockedDirectory(run: RunFixture, lineBreak: string) {
  const path = join(
    run.repository,
    "node_modules",
    `a${lineBreak}::error::injected`,
  );
  await mkdir(path);
  await chmod(path, 0);
  return path;
}

/** A dependency directory to select, below a directory whose name holds a line break. */
async function namedDependencyDirectory(run: RunFixture, lineBreak: string) {
  const path = join(
    run.repository,
    `b${lineBreak}::error::injected`,
    "node_modules",
  );
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "f"), "x");
  return path;
}

async function finishRunLines(
  { stateDirectory }: PruneState,
  remove?: (path: string) => Promise<void>,
) {
  const lines: string[] = [];
  for (const { taskId, record } of (await loadRecords(stateDirectory)).saved)
    await pruneFinishedRun({
      stateDirectory,
      taskId,
      state: record,
      ...(remove && { remove }),
      stderr: (line) => lines.push(line),
    });
  return lines;
}

function assertSingleLines(lines: string[]) {
  for (const line of lines) assert.doesNotMatch(line, /[\r\n]/u);
}

for (const [name, lineBreak] of BREAKS) {
  test(
    `the kept-run line of run-end cleanup stays on one line for a name with ${name}`,
    NOT_ROOT,
    () =>
      withPruneState(async (state) => {
        const run = await addRun(state, { task: "done" });
        const locked = await lockedDirectory(run, lineBreak);
        try {
          const lines = await finishRunLines(state);
          assert.equal(lines.length, 1);
          assertSingleLines(lines);
          assert.ok(
            lines[0]?.includes("a ::error::injected cannot be listed"),
            lines[0],
          );
        } finally {
          await chmod(locked, 0o700);
        }
      }),
  );

  test(`a failed removal of run-end cleanup stays on one line for a name with ${name}`, () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "done", directories: [] });
      await namedDependencyDirectory(run, lineBreak);
      const lines = await finishRunLines(state, async () => {
        throw new Error(`EBUSY${lineBreak}injected`);
      });
      assert.equal(lines.length, 1);
      assertSingleLines(lines);
      assert.ok(
        lines[0]?.includes("b ::error::injected/node_modules: EBUSY injected"),
        lines[0],
      );
    }));

  test(`run-end cleanup's own failure stays on one line for a message with ${name}`, async () => {
    const lines: string[] = [];
    await pruneFinishedRun({
      stateDirectory: "unused",
      taskId: "done",
      state: {
        get runRepository(): never {
          throw new Error(`boom${lineBreak}::error::injected`);
        },
      },
      stderr: (line) => lines.push(line),
    });
    assert.deepEqual(lines, [
      "Could not remove run output of done: boom ::error::injected",
    ]);
  });

  test(
    `prune's skip reasons and paths stay on one line for a name with ${name}`,
    NOT_ROOT,
    () =>
      withPruneState(async (state) => {
        const skipped = await addRun(state, { task: "locked" });
        const selected = await addRun(state, {
          task: "named",
          directories: [],
        });
        const locked = await lockedDirectory(skipped, lineBreak);
        await namedDependencyDirectory(selected, lineBreak);
        try {
          const result = await prune(state, ["--dry-run"]);
          assert.equal(result.exitCode, 0, result.errorText);
          const lines = result.text.split(/[\r\n]/u);
          assert.deepEqual(
            lines.filter((line) => line.startsWith("::")),
            [],
          );
          assert.ok(
            result.text.includes("a ::error::injected cannot be listed"),
            result.text,
          );
          assert.ok(
            result.text.includes("b ::error::injected/node_modules\n"),
            result.text,
          );
        } finally {
          await chmod(locked, 0o700);
        }
      }),
  );
}
