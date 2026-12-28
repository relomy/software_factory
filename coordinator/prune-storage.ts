// The filesystem side of `prune`: measuring a tree, removing one without following links (and giving the owner access to
// a read-only directory it is about to empty), checking a path stays inside the directory it belongs to, and the keep
// list of paths in a run directory that no removal reaches.
import {
  chmod,
  lstat,
  readdir,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

export const contains = (parent: string, path: string) =>
  path === parent || path.startsWith(parent + sep);

// Allocated bytes (`st_blocks * 512`) of a tree, a hard-linked file counted once across `seen`. A path that vanished or
// cannot be read adds nothing: the figure is an estimate, and the removal reports what it could not remove.
export async function allocatedBytes(path: string, seen: Set<string>) {
  const stats = await lstat(path).catch(() => undefined);
  if (!stats) return 0;
  let bytes = 0;
  const key = `${stats.dev}:${stats.ino}`;
  if (stats.nlink <= 1 || !seen.has(key)) bytes += stats.blocks * 512;
  if (stats.nlink > 1) seen.add(key);
  if (stats.isDirectory())
    for (const name of await readdir(path).catch(() => []))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one entry at a time.
      bytes += await allocatedBytes(join(path, name), seen);
  return bytes;
}

const OWNER_ACCESS = 0o700;

// Removes a tree without following links, opening up a read-only directory it is about to empty (and putting it back if
// it stays), and without leaving the filesystem it started on.
async function removeTree(path: string, device: number): Promise<void> {
  const stats = await lstat(path);
  if (stats.dev !== device)
    throw new Error("crosses a filesystem boundary; left in place");
  if (!stats.isDirectory()) return unlink(path);
  // Emptying a directory needs its owner's read, write and search bits; a directory of another user fails here.
  const opened = (stats.mode & OWNER_ACCESS) !== OWNER_ACCESS;
  if (opened) await chmod(path, stats.mode | OWNER_ACCESS);
  try {
    for (const name of await readdir(path))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one entry at a time.
      await removeTree(join(path, name), device);
    await rmdir(path);
  } catch (error) {
    // A directory that stays is left with the mode it had.
    if (opened) await chmod(path, stats.mode).catch(() => undefined);
    throw error;
  }
}

export async function removeEntry(path: string) {
  await removeTree(path, (await lstat(path)).dev);
}

// The real-path containment test: the parent of `path` is inside `container`, so `path` is never reached through a link.
export async function assertContained(path: string, container: string) {
  const parent = await realpath(dirname(path));
  if (!contains(await realpath(container), join(parent, basename(path))))
    throw new Error(`${path} is outside ${container}`);
  const [inside, outside] = [await lstat(path), await lstat(container)];
  if (inside.dev !== outside.dev)
    throw new Error(`${path} is on another filesystem than ${container}`);
}

/** What no removal reaches, relative to a run directory: `.git` is also refused at any depth. */
const KEEP_LIST = [
  "repository/.git",
  "diagnostics",
  "archive",
  "explore-evidence",
  "explore-drafts",
  "tmp",
  "xdg-runtime",
] as const;

export const keptPath = (path: string, runDirectory: string) =>
  path.split(sep).includes(".git") ||
  KEEP_LIST.some((kept) => contains(join(runDirectory, kept), path));
