// Combines the per-file spawn counts of the unit-test halves into the one
// `spawns: <n> from <m> files` line and the one spawn-counts.json that the
// scheduled job outside this repository reads (docs/TESTING.md#spawn-counts).
// Unlike the runner's report, this check can fail: a half whose counts are
// missing or overlap must not pass as a whole suite.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatSpawnTotal, type SpawnCounts } from "./spawn-report.ts";
import { unitTestFiles } from "./unit-test-files.ts";

export function combineSpawnCounts(parts: SpawnCounts[], expected: string[]) {
  const merged: SpawnCounts = {};
  const repeated: string[] = [];
  for (const part of parts) {
    for (const [file, count] of Object.entries(part)) {
      if (file in merged) repeated.push(file);
      merged[file] = count;
    }
  }
  const wanted = new Set(expected);
  const missing = expected.filter((file) => !(file in merged));
  const unexpected = Object.keys(merged).filter((file) => !wanted.has(file));
  const problems = [
    repeated.length > 0 &&
      `in more than one part: ${repeated.sort().join(", ")}`,
    missing.length > 0 && `missing: ${missing.join(", ")}`,
    unexpected.length > 0 && `unexpected: ${unexpected.sort().join(", ")}`,
  ].filter(Boolean);
  if (problems.length > 0) {
    throw new Error(
      `spawn counts do not cover the suite: ${problems.join("; ")}`,
    );
  }
  const files = Object.keys(merged).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const counts = Object.fromEntries(files.map((file) => [file, merged[file]!]));
  return { counts, line: formatSpawnTotal(counts, files) };
}

if (import.meta.main) {
  const [dir, out, ...rest] = process.argv.slice(2);
  if (dir === undefined || out === undefined || rest.length > 0) {
    console.error(
      "usage: node scripts/combine-spawn-counts.ts <directory of part files> <output file>",
    );
    process.exitCode = 2;
  } else {
    try {
      const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
      if (names.length === 0) throw new Error(`no part files in ${dir}`);
      const { counts, line } = combineSpawnCounts(
        names.map(
          (name) =>
            JSON.parse(readFileSync(join(dir, name), "utf8")) as SpawnCounts,
        ),
        unitTestFiles("general"),
      );
      writeFileSync(out, `${JSON.stringify(counts, null, 2)}\n`);
      process.stdout.write(line);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
