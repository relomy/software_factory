// A fixture seed built once per test process, then copied for each test. A seed is a directory
// of repositories whose setup (add, commit, remote, push, ...) is identical for every test that
// asks for the same `key`. Copies are independent: nothing in a copy points back at the seed
// except the absolute paths a caller lists in `rewrite`, which `copySeed` replaces with the
// copy's own. Seeds live under the run's TMPDIR (never /tmp; see docs/TESTING.md) and go away
// when the process exits.
import {
  constants,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let seedRoot: string | undefined;
let counter = 0;
const seeds = new Map<string, Promise<string>>();
const syncSeeds = new Map<string, string>();

function newSeedDirectory(): string {
  if (seedRoot === undefined) {
    const root = mkdtempSync(join(tmpdir(), "fixture-seeds-"));
    seedRoot = root;
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  }
  counter += 1;
  return join(seedRoot, String(counter));
}

// The seed for `key`, built by `build(directory)` the first time it is asked for.
export function seedDirectory(
  key: string,
  build: (directory: string) => void | Promise<void>,
): Promise<string> {
  const existing = seeds.get(key);
  if (existing !== undefined) return existing;
  const directory = newSeedDirectory();
  const built = Promise.resolve(build(directory)).then(() => directory);
  seeds.set(key, built);
  return built;
}

// `seedDirectory` for a `build` that finishes synchronously.
export function seedDirectorySync(
  key: string,
  build: (directory: string) => void,
): string {
  const existing = syncSeeds.get(key);
  if (existing !== undefined) return existing;
  const directory = newSeedDirectory();
  build(directory);
  syncSeeds.set(key, directory);
  return directory;
}

// Copies the seed to `destination` (an existing directory is merged into), then replaces the seed's own
// directory with `destination` in each of `rewrite`, files given relative to the copy.
export function copySeed(
  seed: string,
  destination: string,
  rewrite: string[] = [],
): void {
  cpSync(seed, destination, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });
  for (const file of rewrite) {
    const path = join(destination, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll(seed, destination),
    );
  }
}
