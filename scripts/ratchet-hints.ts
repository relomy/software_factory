import { posix } from "node:path";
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
const maxLinesRule = "eslint(max-lines)";
const ruleHints = new Map([[maxLinesRule, maxLinesHint]]);

// Moment-of-need pointer for a max-lines allowance that grew: the rules stay
// in CODING_STANDARDS.md; the check only names the folder for this file.
function splitHint(files: readonly string[]): string {
  const shown = files.slice(0, maxTransfers);
  const isTest = (file: string) => /\.test$/.test(posix.parse(file).name);
  const lines = shown.map((file) => {
    const { dir, name } = posix.parse(file);
    if (isTest(file)) {
      return `  Make room by moving tests into the test file of the module they cover, or splitting ${file} along the source module's seams.`;
    }
    const folder = dir === "" ? `${name}/` : `${dir}/${name}/`;
    return `  Make room by splitting along a seam: a public module (passes Design checks) or a private module in ${folder} (imported only by ${file}).`;
  });
  const more =
    files.length > shown.length
      ? [`  (+${files.length - shown.length} more files)`]
      : [];
  return [
    ...lines,
    ...more,
    shown.every(isTest)
      ? "  See CODING_STANDARDS.md#splitting-files."
      : "  Parent exports stay unchanged. See CODING_STANDARDS.md#splitting-files.",
  ].join("\n");
}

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
  const grownFiles = new Set<string>();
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
    else if (failure.kind === "growth") {
      kinds.add("growth");
      if (failure.rule === maxLinesRule) grownFiles.add(failure.file);
    } else if (ruleHints.has(failure.rule)) kinds.add(failure.rule);
    else kinds.add("generic");
  }
  return [...kinds].map((kind) => {
    if (kind === typescriptRule)
      return "ratchet hint: Remove the added TypeScript-only allowance entry and use TypeScript at the new code path.";
    if (kind === "count") return countHint;
    if (ruleHints.has(kind)) return ruleHints.get(kind)!;
    if (kind === "transfer") return transferHint([...moves.values()]);
    if (kind === "growth") {
      const hint = failures.some(
        (failure) =>
          failure.rule !== typescriptRule &&
          renames.some(({ to }) => to === failure.file)
      )
        ? `${growthHint} If renamed, run npm run ratchet:transfer -- <from> <to>.`
        : growthHint;
      return grownFiles.size > 0
        ? `${hint}\n${splitHint([...grownFiles])}`
        : hint;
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
