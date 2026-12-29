// Whether the disk alone shows that a run and its tasks hold nothing `prune` could remove, so that git need not be asked
// about the run. It reads the disk afresh, asks git nothing and removes nothing. Private to `prune.ts`.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isMissing } from "../missing-file.ts";
import { keptPath } from "../prune-storage.ts";
import { inputsDirectoryOf } from "../run-storage-directory.ts";
import { DEPENDENCY_NAMES } from "./run-git.ts";

// Only a path that is not there is absent: any other failure is thrown.
const absent = (path: string) =>
  lstat(path).then(
    () => false,
    (error: unknown) => {
      if (isMissing(error)) return true;
      throw error;
    },
  );

// Whether nothing below `directory` has a dependency directory's name, links not followed and the kept folders passed
// over. Every worktree inside the run directory is walked with it, and so is a nested repository, which selection passes
// over: this may find a name selection would not, never the reverse.
async function noDependencyName(
  directory: string,
  runReal: string,
): Promise<boolean> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const named = DEPENDENCY_NAMES.has(entry.name);
    if (!named && !entry.isDirectory()) continue;
    const path = join(directory, entry.name);
    if (keptPath(path, runReal)) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
    if (named || !(await noDependencyName(path, runReal))) return false;
  }
  return true;
}

/**
 * True only when neither the run directory (`runReal`, a real path) nor the `cache/` and `inputs/` folders of `tasks`
 * hold anything to remove. Anything found, missing from the run or unreadable is false, and git is then asked.
 */
export async function nothingOnDisk(
  stateDirectory: string,
  runReal: string,
  tasks: string[],
): Promise<boolean> {
  try {
    for (const task of tasks)
      for (const path of [
        join(stateDirectory, "cache", task),
        inputsDirectoryOf(stateDirectory, task),
      ])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one folder at a time.
        if (!(await absent(path))) return false;
    // Without its own `.git` the run is not one to be sure about.
    if (await absent(join(runReal, "repository", ".git"))) return false;
    return await noDependencyName(runReal, runReal);
  } catch {
    return false;
  }
}
