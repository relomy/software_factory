// The record that `prune --clean-checkouts` deleted tracked files from a run's `repository/`. It lies beside that folder
// and is written before the first deletion. The missing files read as uncommitted deletions to git, so everything that
// reopens, resumes or publishes from a run repository asks here first and refuses. It also names the worktrees to be
// deleted from, in which a missing file is that deletion and not work.
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isMissing } from "./missing-file.ts";

const markerPath = (repositoryPath: string) =>
  join(dirname(repositoryPath), "checkout-cleaned.json");

/** Whether the checkout was cleaned, or a cleaning of it began. A marker that cannot be looked for throws. */
export function isCleanedCheckout(repositoryPath: string) {
  try {
    lstatSync(markerPath(repositoryPath));
    return true;
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return false;
    throw error;
  }
}

/** Why a cleaned checkout is refused. */
export const CLEANED_REFUSAL =
  "`prune --clean-checkouts` deleted tracked files from this checkout, so it cannot be resumed, recovered or published from; its `.git` is complete, and a retry starts a new run repository";

// What the marker says. One that cannot be read, or is not of this shape, says nothing.
function readMarker(repositoryPath: string) {
  const none: { cleanedAt?: string; worktrees: string[] } = { worktrees: [] };
  try {
    const path = markerPath(repositoryPath);
    if (!lstatSync(path).isFile()) return none;
    const marker: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof marker !== "object" || marker === null) return none;
    const cleanedAt =
      "cleanedAt" in marker && typeof marker.cleanedAt === "string"
        ? marker.cleanedAt
        : undefined;
    const names = "worktrees" in marker ? marker.worktrees : undefined;
    const worktrees =
      Array.isArray(names) && names.every((name) => typeof name === "string")
        ? names
        : [];
    return { cleanedAt, worktrees };
  } catch {
    return none;
  }
}

/** The names, under `.sandcastle/worktrees/`, of the worktrees a cleaning set out to delete from. */
export const cleanedWorktrees = (repositoryPath: string): string[] =>
  readMarker(repositoryPath).worktrees;

/**
 * Writes the marker, flushed to disk, with `worktrees` added to those it already names. It is replaced whole, so a
 * reader sees the old one or the new one; the first cleaning's time stays.
 */
export function markCheckoutCleaned(
  repositoryPath: string,
  at: Date,
  worktrees: string[],
) {
  const before = readMarker(repositoryPath);
  const added = worktrees.filter((name) => !before.worktrees.includes(name));
  if (added.length === 0 && isCleanedCheckout(repositoryPath)) return;
  const marker = {
    cleanedAt: before.cleanedAt ?? at.toISOString(),
    worktrees: [...before.worktrees, ...added].sort(),
  };
  const temporary = `${markerPath(repositoryPath)}.tmp`;
  // Whatever an interrupted write left goes first, so that nothing there is opened or followed.
  rmSync(temporary, { force: true });
  const file = openSync(temporary, "wx", 0o600);
  try {
    writeSync(file, `${JSON.stringify(marker)}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, markerPath(repositoryPath));
  const directory = openSync(dirname(repositoryPath), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
