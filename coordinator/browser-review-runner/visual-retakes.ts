// The sets of screenshots of one browser review, and the rule for retaking them after a fix (`docs/coordinator/browser-validation.md`).
// A set is the screenshots taken at one commit. Only the newest complete set is published; the earlier ones stay in the
// run's evidence. Whether a retake is owed is the host's decision: the commits since the newest set changed a UI path.
import { relative } from "node:path";
import { BEFORE_PREFIX, retainScreenshots } from "./browser-screenshots.ts";
import { visualEvidenceRequirement } from "./visual-evidence.ts";

export interface ScreenshotSet {
  directory: string;
  // The commit the screenshots were taken at.
  commit: string;
  // The names of every screenshot the set holds, "before" ones included.
  names: readonly string[];
}

export const isBefore = (name: string) => name.startsWith(BEFORE_PREFIX);

/** The screenshots a retake must reproduce: the set's "after" ones. "Before" screenshots show the base, which the fix
 * does not change, so they are carried over instead. */
export const requiredNames = (set: ScreenshotSet) =>
  set.names.filter((name) => !isBefore(name));

/** Whether a retake holds a screenshot with the name of each one the set it replaces holds. Matching is by name, not
 * count: the same number of pictures of other states is a partial retake. Extra screenshots are fine. */
export const completesRetake = (
  required: readonly string[],
  names: readonly string[],
) => required.length > 0 && required.every((name) => names.includes(name));

/** The retained screenshots as the run's evidence records them: each path relative to the state directory. */
export const evidenceFiles = (
  retained: readonly { name: string; path: string; bytes: number }[],
  stateDirectory: string,
) =>
  retained.map(({ name, path, bytes }) => ({
    name,
    path: relative(stateDirectory, path),
    bytes,
  }));

/** Whether the commits between the newest set and the head change a path of the target's UI. After a second fix, any
 * move of the head owes a retake. */
export const retakeOwed = (
  uiPaths: readonly string[],
  changedPaths: readonly string[],
) =>
  visualEvidenceRequirement({ uiPaths }, changedPaths).matchedPaths.length > 0;

/** Copies the sets into the run's evidence: the newest complete one (the retake, with the base's "before" screenshots
 * carried over from the first set, or the first set when nothing was retaken) at `destination`, and each earlier one
 * beside it. Returns the published screenshots, the commit they were taken at, and the earlier sets. */
export async function retainSets({
  directory,
  codeCommit,
  retakes,
  destination,
  stateDirectory,
}: {
  directory: string;
  codeCommit: string | undefined;
  retakes: readonly ScreenshotSet[];
  destination: string;
  stateDirectory: string;
}) {
  const newest = retakes.at(-1);
  const { retained, rejected } = await retainScreenshots(
    newest?.directory ?? directory,
    destination,
  );
  if (newest) {
    const have = new Set(retained.map(({ name }) => name));
    const carried = await retainScreenshots(
      directory,
      destination,
      (name) => isBefore(name) && !have.has(name),
      // The carried shots share the cap with the retake's own.
      retained.length,
    );
    retained.push(...carried.retained);
  }
  const earlierSets = newest
    ? [{ directory, commit: codeCommit }, ...retakes.slice(0, -1)]
    : [];
  const earlier = [];
  for (const [index, set] of earlierSets.entries()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each set goes to its own destination, in order.
    const kept = await retainScreenshots(
      set.directory,
      `${destination}-earlier-${index + 1}`,
    );
    earlier.push({
      ...(set.commit ? { codeCommit: set.commit } : {}),
      screenshots: evidenceFiles(kept.retained, stateDirectory),
    });
  }
  return {
    retained,
    rejected,
    published: newest?.commit ?? codeCommit,
    earlier,
  };
}
