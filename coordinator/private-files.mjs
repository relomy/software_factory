import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export function ensurePrivateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export function appendPrivate(path, contents) {
  ensurePrivateDirectory(dirname(path));
  appendFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function writePrivate(path, contents) {
  ensurePrivateDirectory(dirname(path));
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Owner-only for an existing tree: directories 0700, files 0600. Symlinks are left alone, and a missing root is fine.
export async function makeTreePrivate(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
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
