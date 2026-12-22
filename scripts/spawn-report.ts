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

// A file with no record started nothing and counts zero. The scheduled job
// accepts exactly one `spawns: <n> from <m> files` line per run, so one half of
// a split run (`part` is "1 of 2") prints `spawns (part 1 of 2): ...`, which it
// does not match; the job that combines the halves prints the plain line.
export function formatSpawnTotal(
  counts: SpawnCounts,
  ran: string[],
  part?: string,
): string {
  const total = ran.reduce((sum, file) => sum + (counts[file] ?? 0), 0);
  const label = part === undefined ? "spawns:" : `spawns (part ${part}):`;
  return `${label} ${total} from ${ran.length} files\n`;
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
  part,
}: {
  dir: string;
  files: string[];
  countsPath?: string;
  part?: string;
}): string {
  try {
    const counts = readSpawnCounts(dir);
    const line = formatSpawnTotal(counts, files, part);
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
