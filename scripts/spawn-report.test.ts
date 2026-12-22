import assert from "node:assert/strict";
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
import {
  formatSpawnTotal,
  readSpawnCounts,
  reportSpawns,
  writeSpawnCounts,
} from "./spawn-report.ts";

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "spawn-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeCounts(dir: string, counts: Record<string, number>) {
  mkdirSync(dir, { recursive: true });
  for (const [file, count] of Object.entries(counts)) {
    writeFileSync(
      join(dir, encodeURIComponent(file)),
      "spawnSync\tgit\n".repeat(count),
    );
  }
}

test("reads the count of each test file from its record", (t) => {
  const dir = join(scratch(t), "counts");
  writeCounts(dir, { "scripts/a.test.ts": 3, "coordinator/b.test.mjs": 1 });
  assert.deepEqual(readSpawnCounts(dir), {
    "scripts/a.test.ts": 3,
    "coordinator/b.test.mjs": 1,
  });
});

test("reading a directory that does not exist counts nothing", (t) => {
  assert.deepEqual(readSpawnCounts(join(scratch(t), "none")), {});
});

test("the total line names the spawns and the files that ran, and files with no record count zero", () => {
  assert.equal(
    formatSpawnTotal({ "a.test.ts": 12, "b.test.ts": 4, "gone.test.ts": 99 }, [
      "a.test.ts",
      "b.test.ts",
      "quiet.test.ts",
    ]),
    "spawns: 16 from 3 files\n",
  );
});

test("the total line has the shape the scheduled job parses", () => {
  assert.match(
    formatSpawnTotal({ "a.test.ts": 1 }, ["a.test.ts"]),
    /^spawns: \d+ from \d+ files\n$/u,
  );
});

test("one half of a split run prints a line the scheduled job does not match", (t) => {
  const line = formatSpawnTotal({ "a.test.ts": 5 }, ["a.test.ts"], "1 of 2");
  assert.equal(line, "spawns (part 1 of 2): 5 from 1 files\n");
  assert.doesNotMatch(line, /^spawns: \d+ from \d+ files$/mu);
  const dir = join(scratch(t), "counts");
  writeCounts(dir, { "a.test.ts": 5 });
  assert.equal(
    reportSpawns({ dir, files: ["a.test.ts"], part: "1 of 2" }),
    line,
  );
});

test("writes the per-file counts of the files that ran, sorted", (t) => {
  const root = scratch(t);
  const path = join(root, "counts.json");
  writeSpawnCounts(path, { "b.test.ts": 2, "a.test.ts": 1, "x.test.ts": 9 }, [
    "b.test.ts",
    "quiet.test.ts",
    "a.test.ts",
  ]);
  const written = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    number
  >;
  assert.deepEqual(written, {
    "a.test.ts": 1,
    "b.test.ts": 2,
    "quiet.test.ts": 0,
  });
  assert.deepEqual(Object.keys(written), [
    "a.test.ts",
    "b.test.ts",
    "quiet.test.ts",
  ]);
});

test("reports the total and writes the counts file", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  writeCounts(dir, { "a.test.ts": 2 });
  const countsPath = join(root, "out.json");
  assert.equal(
    reportSpawns({ dir, files: ["a.test.ts"], countsPath }),
    "spawns: 2 from 1 files\n",
  );
  assert.deepEqual(JSON.parse(readFileSync(countsPath, "utf8")), {
    "a.test.ts": 2,
  });
});

test("a missing record directory totals zero and never throws", (t) => {
  assert.equal(
    reportSpawns({ dir: join(scratch(t), "none"), files: ["a.test.ts"] }),
    "spawns: 0 from 1 files\n",
  );
});

test("a counts file that cannot be written keeps the total line and adds one warning", (t) => {
  const root = scratch(t);
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "a file where a directory is needed");
  const out = reportSpawns({
    dir: join(root, "none"),
    files: ["a.test.ts"],
    countsPath: join(blocker, "out.json"),
  });
  assert.match(
    out,
    /^spawns: 0 from 1 files\nspawn counts not written: .+\n$/u,
  );
});
