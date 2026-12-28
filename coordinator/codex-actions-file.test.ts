import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { readCodexActions } from "./codex-actions.ts";
import { end, exchange, start } from "./codex-actions-fixtures.ts";

async function withRollout(t: TestContext, lines: (string | undefined)[]) {
  const directory = await mkdtemp(join(tmpdir(), "factory-rollout-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "rollout.jsonl");
  await writeFile(path, lines.join("\n") + "\n");
  return { directory, path };
}
const lineOf = (records: unknown[]) =>
  records.map((item) => JSON.stringify(item));
const turn = () => exchange("c1", "npm test", 5);
const noise = (timestamp: string, size: number) =>
  JSON.stringify({
    timestamp,
    type: "noise",
    payload: { text: "x".repeat(size) },
  });

test("a rollout file yields its actions", async (t) => {
  const { path } = await withRollout(t, lineOf(turn()));
  const result = await readCodexActions(path, { start, end });
  assert.equal(result?.actions[0]?.action, "npm-test");
  assert.equal(result?.partial, false);
});

test("bad lines are skipped, the rest is read and the turn is partial", async (t) => {
  const [first, second, third] = lineOf(turn());
  const { path } = await withRollout(t, [
    "{not json",
    first,
    "null",
    second,
    "",
    third,
    '{"truncated":',
  ]);
  const result = await readCodexActions(path, { start, end });
  assert.equal(result?.actions.length, 1);
  assert.equal(result?.actions[0]?.outcome, "completed");
  assert.equal(result?.partial, true);
});

test("a file over 4 MiB is read from its tail window instead of being discarded", async (t) => {
  const { path } = await withRollout(t, [
    ...Array.from({ length: 5 }, () =>
      noise("2026-11-20T11:00:00.000Z", 1024 * 1024),
    ),
    ...lineOf(turn()),
  ]);
  const result = await readCodexActions(path, { start, end });
  assert.equal(result?.actions.length, 1);
  assert.equal(result?.actions[0]?.action, "npm-test");
  assert.equal(result?.partial, false);
});

test("a window that reaches back past the 4 MiB tail is partial", async (t) => {
  const { path } = await withRollout(t, [
    ...Array.from({ length: 5 }, () =>
      noise("2026-11-20T12:00:00.500Z", 1024 * 1024),
    ),
    ...lineOf(turn()),
  ]);
  const result = await readCodexActions(path, { start, end });
  assert.equal(result?.partial, true);
});

test("a missing file, a directory and a symbolic link yield no actions", async (t) => {
  const { directory, path } = await withRollout(t, lineOf(turn()));
  await symlink(path, join(directory, "link.jsonl"));
  const results = await Promise.all(
    [
      join(directory, "absent.jsonl"),
      directory,
      join(directory, "link.jsonl"),
    ].map((target) => readCodexActions(target, { start, end })),
  );
  assert.deepEqual(results, [null, null, null]);
});
