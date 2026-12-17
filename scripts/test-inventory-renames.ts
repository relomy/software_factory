// The renames Git detects between the base ref and the working tree, as head
// path -> base path. Untracked files count, so the working tree is staged into a
// scratch copy of the index; the caller's index is not touched.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "./test-inventory-worktree.ts";

export function detectRenames(
  root: string,
  baseRef: string,
): Map<string, string> {
  const commit = git(root, [
    "rev-parse",
    "--verify",
    `${baseRef}^{commit}`,
  ]).trim();
  const scratch = mkdtempSync(join(tmpdir(), "test-inventory-index-"));
  const index = join(scratch, "index");
  try {
    const real = resolve(
      root,
      git(root, ["rev-parse", "--git-path", "index"]).trim(),
    );
    try {
      copyFileSync(real, index);
    } catch {
      git(root, ["read-tree", commit], { GIT_INDEX_FILE: index });
    }
    git(root, ["add", "--all", "--", "."], { GIT_INDEX_FILE: index });
    const listing = git(
      root,
      ["diff-index", "--cached", "-M", "--name-status", "-z", commit],
      { GIT_INDEX_FILE: index },
    );
    return parseRenames(listing);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// `-z` output is NUL-separated: a status, then one path (two for a rename).
function parseRenames(listing: string): Map<string, string> {
  const renames = new Map<string, string>();
  const fields = listing.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i] ?? "";
    if (status.startsWith("R")) {
      const from = fields[i + 1];
      const to = fields[i + 2];
      if (from !== undefined && to !== undefined) renames.set(to, from);
      i += 2;
    } else if (status.startsWith("C")) i += 2;
    else if (status !== "") i += 1;
  }
  return renames;
}
