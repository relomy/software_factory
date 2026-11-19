import type { Failure } from "./ratchet.ts";

type Rename = { from: string; to: string };

const maxLinesHint =
  "ratchet hint: Split along seams; see CODING_STANDARDS.md ‘Splitting files’. Do not add an allowance entry.";
const genericHint =
  "ratchet hint: Follow the rollout procedure in docs/ratchet-rollout.md.";
const growthHint =
  "ratchet hint: An allowance cannot grow. See docs/ratchet-rollout.md#transfer-shrink-report.";
const ruleHints = new Map([["eslint(max-lines)", maxLinesHint]]);

function hints(
  failures: readonly Failure[],
  renames: readonly Rename[]
): string[] {
  const kinds = new Set<string>();
  for (const failure of failures) {
    if (failure.message.startsWith("allowance grew")) kinds.add("growth");
    else if (ruleHints.has(failure.rule)) kinds.add(failure.rule);
    else kinds.add("generic");
  }
  return [...kinds].map((kind) => {
    if (ruleHints.has(kind)) return ruleHints.get(kind)!;
    if (kind === "growth") {
      return failures.some((failure) =>
        renames.some(({ to }) => to === failure.file)
      )
        ? `${growthHint} If renamed, run npm run ratchet:transfer -- <from> <to>.`
        : growthHint;
    }
    return genericHint;
  });
}

export function formatRatchetFailures(
  failures: readonly Failure[],
  renames: readonly Rename[] = []
): string {
  if (failures.length === 0) return "";
  const lines = failures.map(
    ({ file, line, column, rule, message }) =>
      `${file}:${line}:${column}: ${rule}: ${message}`
  );
  lines.push(`ratchet: ${failures.length} check failure(s)`);
  lines.push(...hints(failures, renames));
  return lines.join("\n");
}
