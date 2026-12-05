// The run's diff base (GLOSSARY.md): the commit its change is measured from, which setup and check commands see as
// `FACTORY_DIFF_BASE`. The one place the rule lives: the review comparison base (the merge-base a PR-head review
// records) when the run has one, otherwise the starting commit, otherwise nothing. Its inputs may come from saved run
// state, which is unvalidated JSON, so anything but a full commit hash counts as unknown and it never throws.
const FULL_SHA = /^[a-f0-9]{40}$/u;

const known = (commit: unknown) =>
  typeof commit === "string" && FULL_SHA.test(commit) ? commit : undefined;

export function diffBase({
  startingCommit,
  reviewBase,
}: {
  startingCommit?: unknown;
  reviewBase?: unknown;
}): string | undefined {
  return known(reviewBase) ?? known(startingCommit);
}
