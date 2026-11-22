import type { Allowance, Failure } from "./ratchet.ts";
import { typescriptRule } from "./ratchet-typescript.ts";

type Rename = { from: string; to: string };

const maxLinesHint =
  "ratchet hint: Split along seams; see CODING_STANDARDS.md ‘Splitting files’. Do not add an allowance entry.";
const genericHint =
  "ratchet hint: Follow the rollout procedure in docs/ratchet-rollout.md.";
const growthHint =
  "ratchet hint: An allowance cannot grow. See docs/ratchet-rollout.md#transfer-shrink-report.";
const countHint =
  "ratchet hint: A listed file may not grow past its merge-base count. Reduce it or split along seams; see docs/ratchet-rollout.md#count-rules.";
// Printed after a transfer: it edits the Allowance only and never asks Git.
export const transferNote =
  "Git must detect the move as a rename (similarity threshold) in the staged index and in the pull request comparison; --transfer cannot override that.";
const transferDoc = "docs/ratchet-rollout.md#transfer-shrink-report";
const maxTransfers = 3;
const ruleHints = new Map([["eslint(max-lines)", maxLinesHint]]);

// A new violation on the target of a rename whose source still holds an
// allowance entry is a grandfathered file that was moved without a transfer.
function untransferred(
  failure: Failure,
  renames: readonly Rename[],
  allowance: Allowance
): Rename | undefined {
  if (failure.kind !== "violation") return undefined;
  return renames.find(
    ({ from, to }) => to === failure.file && allowance[from] !== undefined
  );
}

function transferHint(moves: readonly Rename[]): string {
  const shown = moves.slice(0, maxTransfers);
  const commands = shown
    .map(({ from, to }) => `npm run ratchet:transfer -- ${from} ${to}`)
    .join("; ");
  const more =
    moves.length > shown.length
      ? ` (+${moves.length - shown.length} more)`
      : "";
  return `ratchet hint: Renamed, not transferred. Run ${commands}${more}. See ${transferDoc}.`;
}

function hints(
  failures: readonly Failure[],
  renames: readonly Rename[],
  allowance: Allowance
): string[] {
  const kinds = new Set<string>();
  const moves = new Map<string, Rename>();
  for (const failure of failures) {
    if (failure.rule === typescriptRule) {
      if (failure.kind === "growth") kinds.add(typescriptRule);
      continue;
    }
    if (failure.kind === "count") {
      kinds.add("count");
      continue;
    }
    const move = untransferred(failure, renames, allowance);
    if (move) moves.set(`${move.from} ${move.to}`, move);
    if (move) kinds.add("transfer");
    else if (failure.kind === "growth") kinds.add("growth");
    else if (ruleHints.has(failure.rule)) kinds.add(failure.rule);
    else kinds.add("generic");
  }
  return [...kinds].map((kind) => {
    if (kind === typescriptRule)
      return "ratchet hint: Remove the added TypeScript-only allowance entry and use TypeScript at the new code path.";
    if (kind === "count") return countHint;
    if (ruleHints.has(kind)) return ruleHints.get(kind)!;
    if (kind === "transfer") return transferHint([...moves.values()]);
    if (kind === "growth") {
      return failures.some(
        (failure) =>
          failure.rule !== typescriptRule &&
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
  renames: readonly Rename[] = [],
  allowance: Allowance = {}
): string {
  if (failures.length === 0) return "";
  const lines = failures.map(
    ({ file, line, column, rule, message }) =>
      `${file}:${line}:${column}: ${rule}: ${message}`
  );
  lines.push(`ratchet: ${failures.length} check failure(s)`);
  lines.push(...hints(failures, renames, allowance));
  return lines.join("\n");
}
