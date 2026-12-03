import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";

export function ensurePrivateDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export function appendPrivate(path: string, contents: string) {
  ensurePrivateDirectory(dirname(path));
  appendFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function writePrivate(path: string, contents: string) {
  ensurePrivateDirectory(dirname(path));
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Owner-only for an existing tree: directories 0700, files 0600. Symlinks are left alone, and a missing root is fine.
export async function makeTreePrivate(root: string) {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException)?.code === "ENOENT" ||
      (error as NodeJS.ErrnoException)?.code === "ENOTDIR"
    )
      return;
    throw error;
  }
  await chmod(root, 0o700);
  for (const entry of entries) {
    const path = join(root, entry.name);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: finish each evidence subtree before visiting its next sibling.
    if (entry.isDirectory()) await makeTreePrivate(path);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: finish each evidence subtree before visiting its next sibling.
    else if (entry.isFile()) await chmod(path, 0o600);
  }
}
