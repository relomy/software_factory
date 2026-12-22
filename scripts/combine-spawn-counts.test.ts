import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { combineSpawnCounts } from "./combine-spawn-counts.ts";
import { unitTestFiles, unitTestPart } from "./unit-test-files.ts";

const repoRoot = join(import.meta.dirname, "..");
const cli = join(import.meta.dirname, "combine-spawn-counts.ts");

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "combine-spawn-counts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the halves' counts are one set of counts and one total line for the whole suite", () => {
  const { counts, line } = combineSpawnCounts(
    [{ "b.test.ts": 2 }, { "a.test.ts": 1, "c.test.ts": 0 }],
    ["a.test.ts", "b.test.ts", "c.test.ts"],
  );
  assert.deepEqual(counts, { "a.test.ts": 1, "b.test.ts": 2, "c.test.ts": 0 });
  assert.deepEqual(Object.keys(counts), [
    "a.test.ts",
    "b.test.ts",
    "c.test.ts",
  ]);
  assert.equal(line, "spawns: 3 from 3 files\n");
  assert.match(line, /^spawns: \d+ from \d+ files\n$/u);
});

test("a missing, repeated or unexpected file is an error, so a lost half cannot pass", () => {
  const expected = ["a.test.ts", "b.test.ts"];
  assert.throws(
    () => combineSpawnCounts([{ "a.test.ts": 1 }], expected),
    /missing.*b\.test\.ts/s,
  );
  assert.throws(
    () =>
      combineSpawnCounts(
        [{ "a.test.ts": 1 }, { "a.test.ts": 1, "b.test.ts": 1 }],
        expected,
      ),
    /more than one part.*a\.test\.ts/s,
  );
  assert.throws(
    () =>
      combineSpawnCounts(
        [{ "a.test.ts": 1, "b.test.ts": 1, "z.test.ts": 1 }],
        expected,
      ),
    /unexpected.*z\.test\.ts/s,
  );
});

test("the command combines the part files of a directory and writes the counts file", (t) => {
  const root = scratch(t);
  const parts = join(root, "parts");
  mkdirSync(parts);
  const general = unitTestFiles("general", repoRoot);
  for (const part of [1, 2])
    writeFileSync(
      join(parts, `spawn-counts-part-${part}.json`),
      JSON.stringify(
        Object.fromEntries(unitTestPart(general, part, 2).map((f) => [f, 2])),
      ),
    );
  const out = join(root, "spawn-counts.json");
  const result = spawnSync(process.execPath, [cli, parts, out], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `spawns: ${general.length * 2} from ${general.length} files\n`,
  );
  const written = JSON.parse(readFileSync(out, "utf8")) as Record<
    string,
    number
  >;
  assert.deepEqual(Object.keys(written), [...general].sort());

  rmSync(join(parts, "spawn-counts-part-2.json"));
  const lost = spawnSync(
    process.execPath,
    [cli, parts, join(root, "lost.json")],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  assert.equal(lost.status, 1);
  assert.equal(lost.stdout, "");
  assert.match(lost.stderr, /missing/u);
});

test("the command rejects wrong arguments and an empty directory", (t) => {
  const root = scratch(t);
  const none = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage: node scripts\/combine-spawn-counts\.ts/u);
  const empty = spawnSync(process.execPath, [cli, root, join(root, "o.json")], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(empty.status, 1);
  assert.equal(empty.stdout, "");
});
