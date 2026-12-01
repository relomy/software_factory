// Count-valued Ratchet rules: rules whose violation carries a per-file count
// (a measure). Check mode compares a listed file's count with the same file's
// content at the merge-base. See docs/ratchet-rollout.md "Count rules".
import type { CountRule } from "./ratchet.ts";

export const maxLinesRule = "eslint(max-lines)";

// Counts lines as Oxlint's `eslint/max-lines` does with blank and comment lines
// counted: lines end at `\n` (a lone `\r` does not end one), and a final line
// terminator does not start another line.
export function countLines(content: string): number {
  const parts = content.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

export const countRules: Record<string, CountRule> = {
  [maxLinesRule]: {
    unit: "lines",
    // Keep equal to `eslint/max-lines` `max` in .oxlintrc.json; a test checks it.
    limit: 300,
    measure: countLines,
  },
};
