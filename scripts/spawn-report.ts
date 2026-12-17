// Counts the processes each test file started. The unit runner records them
// (scripts/run-unit-tests/spawn-count-preload.ts) and prints one total line after
// the run. The count is informational: nothing here fails a run. A scheduled job
// outside this repository parses the line, so its format is pinned by a test.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type SpawnCounts = Record<string, number>;

// One record file per test file, one line per process started.
export function readSpawnCounts(dir: string): SpawnCounts {
  const counts: SpawnCounts = {};
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return counts;
  }
  for (const name of names) {
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    counts[decodeURIComponent(name)] = lines.filter(Boolean).length;
  }
  return counts;
}

// A file with no record started nothing and counts zero.
export function formatSpawnTotal(counts: SpawnCounts, ran: string[]): string {
  const total = ran.reduce((sum, file) => sum + (counts[file] ?? 0), 0);
  return `spawns: ${total} from ${ran.length} files\n`;
}

// The per-file counts of the files that ran, sorted by name, for a CI step to upload.
export function writeSpawnCounts(
  path: string,
  counts: SpawnCounts,
  ran: string[],
): void {
  const perFile = Object.fromEntries(
    [...ran]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((file) => [file, counts[file] ?? 0]),
  );
  writeFileSync(path, `${JSON.stringify(perFile, null, 2)}\n`);
}

// Never throws: a count that cannot be read or written is one warning line.
export function reportSpawns({
  dir,
  files,
  countsPath,
}: {
  dir: string;
  files: string[];
  countsPath?: string;
}): string {
  try {
    const counts = readSpawnCounts(dir);
    const line = formatSpawnTotal(counts, files);
    if (countsPath === undefined) return line;
    try {
      writeSpawnCounts(countsPath, counts, files);
    } catch (error) {
      return `${line}spawn counts not written: ${error instanceof Error ? error.message : String(error)}\n`;
    }
    return line;
  } catch (error) {
    return `spawn count unreadable: ${error instanceof Error ? error.message : String(error)}\n`;
  }
}
