// The run's diff base (GLOSSARY.md): the commit its change is measured from, which setup and check commands see as
// `FACTORY_DIFF_BASE`. The one place the rule lives. A review run (one with a review record) measures from the review
// comparison base, the merge-base its record holds, and has none when that is unknown: never the pull request head
// it starts from. Any other run measures from its starting commit. The inputs come from saved run state, which is
// unvalidated JSON, so anything but a full commit hash counts as unknown and it never throws.
const FULL_SHA = /^[a-f0-9]{40}$/u;

const known = (commit: unknown) =>
  typeof commit === "string" && FULL_SHA.test(commit) ? commit : undefined;

// The saved run state the diff base derives from. A new run passes what it is about to record.
export interface SavedDiffBaseInputs {
  startingCommit?: unknown;
  pullRequestReview?: unknown;
}

export function diffBaseOfSavedRun({
  startingCommit,
  pullRequestReview,
}: SavedDiffBaseInputs): string | undefined {
  if (pullRequestReview === undefined || pullRequestReview === null)
    return known(startingCommit);
  return typeof pullRequestReview === "object" &&
    "mergeBase" in pullRequestReview
    ? known(pullRequestReview.mergeBase)
    : undefined;
}

// The sandbox environment that carries the diff base: nothing when it is unknown.
export const diffBaseEnv = (
  diffBase: string | undefined,
): Record<string, string> => (diffBase ? { FACTORY_DIFF_BASE: diffBase } : {});
