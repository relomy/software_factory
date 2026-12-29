// The record that `prune --clean-checkouts` deleted tracked files from a run's `repository/`. It lies beside that folder
// and is written before the first deletion. The missing files read as uncommitted deletions to git, so everything that
// reopens, resumes or publishes from a run repository asks here first and refuses.
import { closeSync, fsyncSync, lstatSync, openSync, writeSync } from "node:fs";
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

/** Writes the marker, flushed to disk; one already there stays. */
export function markCheckoutCleaned(repositoryPath: string, at: Date) {
  if (isCleanedCheckout(repositoryPath)) return;
  const file = openSync(markerPath(repositoryPath), "wx", 0o600);
  try {
    writeSync(file, `${JSON.stringify({ cleanedAt: at.toISOString() })}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  const directory = openSync(dirname(repositoryPath), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
