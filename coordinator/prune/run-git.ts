// What `prune` asks git about a run repository: its worktrees, whether they are clean, and which dependency directories
// in them git ignores with nothing tracked beneath and no repository inside. Private to `prune.ts`; it reads git and the
// disk and removes nothing.
import { readdir, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join, relative } from "node:path";
import { hostGit } from "../host-git.ts";
import { isMissing } from "../missing-file.ts";
import { contains } from "../prune-storage.ts";

/** The directory names prune treats as removable dependency or cache directories. */
export const DEPENDENCY_NAMES = new Set([
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".ruff_cache",
]);

// A condition git or the saved record shows: the run is not clean or its refs do not match. Anything else thrown while
// selecting a run (a filesystem error, a bug) is not that, and is reported as an error rather than as a dirty run.
export class NotCleanError extends Error {}

// Host git through the shared `hostGit` machinery, without optional locks and without the fsmonitor, so reading a
// run repository's status changes nothing in it. Git's own exit code is data here (`check-ignore` exits 1 for "not
// ignored"); a failure to run git at all throws.
async function git(cwd: string, ...args: string[]) {
  try {
    const stdout = hostGit(
      cwd,
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      ...args,
    );
    return { code: 0, stdout };
  } catch (error) {
    if (
      error instanceof Error &&
      "status" in error &&
      typeof error.status === "number"
    )
      return {
        code: error.status,
        stdout:
          "stdout" in error && typeof error.stdout === "string"
            ? error.stdout
            : "",
      };
    throw error;
  }
}

// The real path, or undefined when the path is missing; any other failure (EACCES, ELOOP) is a real error.
export async function realpathIfPresent(path: string) {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return undefined;
    throw error;
  }
}

// Every worktree of the run repository, itself included, inside the run directory.
export async function worktreeRoots(runDirectory: string, repository: string) {
  const listed = await git(repository, "worktree", "list", "--porcelain");
  if (listed.code !== 0) throw new NotCleanError("git worktree list failed");
  const roots = new Set<string>();
  for (const line of listed.stdout.split("\n"))
    if (line.startsWith("worktree ")) {
      const listedPath = line.slice("worktree ".length);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One worktree at a time.
      const root = await realpathIfPresent(listedPath);
      if (root === undefined)
        throw new NotCleanError(`worktree ${listedPath} is missing`);
      if (!contains(runDirectory, root))
        throw new NotCleanError(
          `worktree ${root} is outside the run directory`,
        );
      // Without its `.git` file git answers for the parent repository, whose index does not know these files.
      // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
      const top = await git(root, "rev-parse", "--show-toplevel");
      if (
        top.code !== 0 ||
        // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
        (await realpathIfPresent(top.stdout.replace(/\n$/u, ""))) !== root
      )
        throw new NotCleanError(`worktree ${root} is not its own git checkout`);
      roots.add(root);
    }
  return [...roots];
}

// Throws when git cannot show that every checkout is clean and the task ref still names the recorded head.
export async function assertClean(
  roots: string[],
  repository: string,
  taskRef: unknown,
  head: unknown,
) {
  for (const root of roots) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
    const status = await git(root, "status", "--porcelain");
    if (status.code !== 0 || status.stdout !== "")
      throw new NotCleanError(`${root} is not clean`);
  }
  if (typeof taskRef !== "string" || !taskRef.startsWith("refs/"))
    throw new NotCleanError("the task ref is not recorded");
  const ref = await git(repository, "rev-parse", "--verify", taskRef);
  if (ref.code !== 0 || ref.stdout.trim() !== head)
    throw new NotCleanError("the task ref does not point at the recorded head");
}

// A listed name is removable only when git ignores it and tracks nothing beneath it. The path is given to git as a
// literal: `./` keeps a name like `:(top)q` from being read as pathspec magic by `check-ignore`, which has no literal mode.
async function removableByGit(root: string, subpath: string) {
  const ignored = await git(root, "check-ignore", "-q", "--", `./${subpath}`);
  if (ignored.code === 1) return false;
  if (ignored.code !== 0) throw new NotCleanError("git check-ignore failed");
  const tracked = await git(
    root,
    "--literal-pathspecs",
    "ls-files",
    "-z",
    "--",
    subpath,
  );
  if (tracked.code !== 0) throw new NotCleanError("git ls-files failed");
  return tracked.stdout === "";
}

// The entries of a directory, or none of one that cannot be listed: the removal lists a directory before it deletes
// anything beneath it, so nothing under an unreadable one goes.
async function listable(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM")
    )
      return [];
    throw error;
  }
}

// Whether a `.git` entry lies anywhere in the tree, links not followed.
async function holdsRepository(directory: string): Promise<boolean> {
  for (const entry of await listable(directory)) {
    if (entry.name === ".git") return true;
    if (
      entry.isDirectory() &&
      // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
      (await holdsRepository(join(directory, entry.name)))
    )
      return true;
  }
  return false;
}

/**
 * The dependency directories of one checkout that can go (`found`). Another worktree or a nested repository (a `.git`
 * entry) is not walked, as this checkout's git says nothing of its files, and a directory that holds one stays (`held`).
 */
export async function findDependencyDirectories(root: string) {
  const found: string[] = [];
  const held: string[] = [];
  const walk = async (directory: string) => {
    const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
    if (directory !== root && entries.some((entry) => entry.name === ".git"))
      return;
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      const isLink = entry.isSymbolicLink();
      if (DEPENDENCY_NAMES.has(entry.name) && (isLink || entry.isDirectory())) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
        if (await removableByGit(root, relative(root, path))) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one directory at a time.
          if (isLink || !(await holdsRepository(path))) {
            found.push(path);
            continue;
          }
          held.push(path);
        }
      }
      if (entry.isDirectory())
        // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
        await walk(path);
    }
  };
  await walk(root);
  return { found, held };
}
