// Whether a review must show screenshots, and everything said about it: the notice in the review prompt, the
// Correction turn when there are none, and the unmet note. The rule is host-side (ADR 0012, ADR 0014): the allowlist
// entry names the UI paths, and a changed path under one of them is a match no reviewer may waive.

export interface VisualEvidenceRequirement {
  readonly matchedPaths: readonly string[]; // empty means not required
  notice: () => string | undefined;
  correction: (retainedCount: number) => { prompt: string } | undefined;
  unmetNote: (retainedCount: number) => string | undefined;
}

// An entry ending in `/` is a directory; any other names one file.
const matches = (uiPath: string, path: string) =>
  uiPath.endsWith("/") ? path.startsWith(uiPath) : path === uiPath;

// File names are the head's own text: nothing in one may break out of its code span or its line.
const listed = (paths: readonly string[]) =>
  paths
    .map((path) => `- \`${path.replaceAll(/[`\p{Cc}]/gu, " ")}\``)
    .join("\n");

export function visualEvidenceRequirement(
  { uiPaths = [] }: { uiPaths?: readonly string[] },
  changedPaths: readonly string[]
): VisualEvidenceRequirement {
  const matchedPaths = changedPaths.filter((path) =>
    uiPaths.some((uiPath) => matches(uiPath, path))
  );
  let correctionSent = false;
  // Required, and still not met.
  const unmet = (retainedCount: number) =>
    matchedPaths.length > 0 && retainedCount === 0;
  return {
    matchedPaths,
    notice: () =>
      matchedPaths.length === 0
        ? undefined
        : `**Screenshots are required for this review.** The change touches these UI paths, and explaining why you did not use the browser does not waive the requirement:\n\n${listed(matchedPaths)}`,
    correction: (retainedCount) => {
      if (!unmet(retainedCount)) return undefined;
      correctionSent = true;
      return {
        prompt: `Screenshots are required for this review and none were retained. The change touches these UI paths:\n\n${listed(matchedPaths)}\n\nTake them now, of each changed route at 390 and 1440 pixels wide unless the issue asks otherwise, save them as PNG files in the screenshot directory, and return your result again.`,
      };
    },
    unmetNote: (retainedCount) =>
      unmet(retainedCount)
        ? `**Unmet visual evidence.** No screenshots were retained, and they are required because the change touches these UI paths. ${correctionSent ? "A Correction turn was spent on them." : "No Correction turn was spent on them."}\n\n${listed(matchedPaths)}`
        : undefined,
  };
}
