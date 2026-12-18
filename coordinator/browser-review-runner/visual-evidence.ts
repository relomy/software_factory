// Whether a review must show screenshots, and everything said about it: the notice in the review prompt, the
// Correction turn when there are none, and the unmet note. The rule is host-side (ADR 0012, ADR 0014): the allowlist
// entry names the UI paths, and a changed path under one of them is a match no reviewer may waive.

import { neutralizeMarkers } from "../markers.ts";

// What became of the phase's one Correction turn: not spent on screenshots, spent on them, or spent on them with a
// reply that could not be used.
export type CorrectionTurn = "unspent" | "spent" | "unusable-reply";

const SPENT: Record<CorrectionTurn, string> = {
  unspent: "No Correction turn was spent on them.",
  spent: "A Correction turn was spent on them.",
  "unusable-reply":
    "A Correction turn was spent on them, and its reply was unusable.",
};

export interface VisualEvidenceRequirement {
  readonly matchedPaths: readonly string[]; // empty means not required
  notice: () => string | undefined;
  correction: (
    retainedCount: number,
    screenshotDirectory: string,
  ) => { prompt: string; capturePrompt: string } | undefined;
  unmetNote: (
    retainedCount: number,
    correctionTurn: CorrectionTurn,
  ) => string | undefined;
}

// The width rule, defined once for the review prompt (`{{captureWidths}}`) and the Correction turn.
export const CAPTURE_WIDTHS =
  "the widths in the testing docs the repository's AGENTS.md points to, or 390 and 1440 pixels wide when they name none";

// An entry ending in `/` is a directory, one ending in `*` is a filename prefix (the text before the `*`), and any
// other names one file. A `*` anywhere else is not supported and matches literally.
const matches = (uiPath: string, path: string) =>
  uiPath.endsWith("/")
    ? path.startsWith(uiPath)
    : uiPath.endsWith("*")
      ? path.startsWith(uiPath.slice(0, -1))
      : path === uiPath;

// File names are the head's own text: nothing in one may break out of its code span or its line, or pass for a
// factory marker in a comment.
const code = (path: string) =>
  `\`${neutralizeMarkers(path.replaceAll(/[`\p{Cc}]/gu, " "))}\``;
const listed = (paths: readonly string[]) =>
  paths.map((path) => `- ${code(path)}`).join("\n");

export function visualEvidenceRequirement(
  { uiPaths = [] }: { uiPaths?: readonly string[] },
  changedPaths: readonly string[],
): VisualEvidenceRequirement {
  const matchedPaths = changedPaths.filter((path) =>
    uiPaths.some((uiPath) => matches(uiPath, path)),
  );
  // Required, and still not met.
  const unmet = (retainedCount: number) =>
    matchedPaths.length > 0 && retainedCount === 0;
  return {
    matchedPaths,
    notice: () =>
      matchedPaths.length === 0
        ? undefined
        : `**Screenshots are required for this review.** The change touches these UI paths, and explaining why you did not use the browser does not waive the requirement:\n\n${listed(matchedPaths)}`,
    correction: (retainedCount, screenshotDirectory) => {
      if (!unmet(retainedCount)) return undefined;
      const capture = `Screenshots are required for this review and none were retained. The change touches these UI paths:\n\n${listed(matchedPaths)}\n\nTake them now, of each changed route at ${CAPTURE_WIDTHS}, unless the issue asks otherwise, and save them as PNG files in \`${screenshotDirectory}\`.`;
      return {
        capturePrompt: `${capture} If the browser or the app does not run, say so. Change nothing else.`,
        prompt: `${capture} If the browser or the app does not run, return \`blocked\` with that as the \`blocker\`.\n\nThe result you give now replaces your earlier one, so give exactly one complete result as your final output, in its \`report\` member: the verdict, \`summary\` and \`details\`, and, if you committed, \`prSummary\`, \`prEvidence\` and \`prMergeDanger\`.`,
      };
    },
    unmetNote: (retainedCount, correctionTurn) =>
      unmet(retainedCount)
        ? `**Unmet visual evidence.** No screenshots were retained. ${SPENT[correctionTurn]} They are required because the change touches these UI paths: ${matchedPaths.map(code).join(", ")}`
        : undefined,
  };
}
