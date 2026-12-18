// The text of a move proof: one block per pair listing tolerated additions and
// every difference with its source lines (with `--summary`, the tolerated counts
// only), then a summary and the reasons a run fails.
import type { Finding } from "./test-inventory-finding.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";

export type MoveProof = {
  ok: boolean;
  text: string;
  reasons: string[];
  /** Advisory lines listed (not gated); the final RESULT line shows the count. */
  advisory: number;
  /** The `advisory by kind:` line, or none without an advisory. */
  advisoryKinds?: string;
};

/** One line counting the advisories by label: most first, then by label. */
export function advisoryKindsLine(kinds: Map<string, number>): string {
  const parts = [...kinds]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .map(([label, n]) => `${n} ${label}`);
  return `advisory by kind: ${parts.join(", ")}`;
}

/** Differences listed per pair; the count in the summary stays complete. */
const MAX_LISTED = 40;

export function describePair(
  title: string,
  result: MoveComparison,
  baseParsed: ParsedSource[],
  headParsed: ParsedSource[],
  /** `--summary`: omit the source lines of tolerated findings; their counts stay. */
  omitToleratedLines = false,
): string {
  const lines = [title];
  const order = [
    "added export",
    "added import",
    "added import comment",
    "re-export",
    "added extraction code",
    "added call site",
    "added import binding",
    "import path edit",
    "removed import",
    "moved-in import",
    "comment",
  ];
  const advisory = result.findings.filter((f) => f.advisory);
  const tolerated = result.findings.filter((f) => !f.fails && !f.advisory);
  const summary = order
    .map(
      (name) =>
        [name, tolerated.filter((f) => f.label === name).length] as const,
    )
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}${n > 1 ? "s" : ""}`);
  if (summary.length > 0) lines.push(`  tolerated: ${summary.join(", ")}`);
  const baseLines = linesByFile(baseParsed);
  const headLines = linesByFile(headParsed);
  const failing = result.findings.filter((f) => f.fails);
  const lineOf = (finding: Finding) => {
    const detail = finding.detail ? ` ${finding.detail}` : "";
    const margin = finding.fails || finding.advisory ? "  " : "    ";
    return `${margin}[${finding.label}]${detail}`;
  };
  const list = (findings: Finding[]) => {
    for (const finding of findings) {
      lines.push(
        lineOf(finding),
        ...sideLines("-", finding.removed, baseLines),
        ...sideLines("+", finding.added, headLines),
      );
    }
  };
  if (!omitToleratedLines) list(tolerated);
  if (advisory.length > 0) {
    lines.push(
      `  advisory, not a gate (${advisory.length}): justify each runtime difference in the PR body`,
    );
    list(advisory.slice(0, MAX_LISTED));
    if (advisory.length > MAX_LISTED) {
      lines.push(`  ... and ${advisory.length - MAX_LISTED} more advisories`);
    }
  }
  list(failing.slice(0, MAX_LISTED));
  if (failing.length > MAX_LISTED) {
    lines.push(`  ... and ${failing.length - MAX_LISTED} more differences`);
  }
  if (result.unaligned) lines.push(`  ${result.unaligned}`);
  return lines.join("\n");
}

function linesByFile(parsed: ParsedSource[]): Map<string, string[]> {
  return new Map(parsed.map((p) => [p.file, p.lines]));
}

function sideLines(
  sign: "-" | "+",
  tokens: Finding["added"],
  text: Map<string, string[]>,
): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const token of tokens) {
    const at = `${token.file}:${token.line}`;
    if (seen.has(at)) continue;
    seen.add(at);
    const source = text.get(token.file)?.[token.line - 1] ?? "";
    lines.push(`    ${sign} ${at}: ${source.trimEnd()}`);
  }
  return lines;
}

export function summarize(input: {
  blocks: string[];
  problems: string[];
  failures: number;
  tolerated: number;
  advisory?: number;
  advisoryKinds?: Map<string, number>;
  /** Heads whose types could not be stripped, reported apart from any diff. */
  stripErrors?: string[];
  pairs: number;
  unaligned: number;
}): MoveProof {
  const { blocks, problems, failures, tolerated, pairs, unaligned } = input;
  const { advisory = 0, stripErrors = [] } = input;
  const plural = (n: number, word: string) =>
    `${n} ${word}${n === 1 ? "" : "s"}`;
  const reasons: string[] = [];
  if (failures > 0)
    reasons.push(`move proof: ${plural(failures, "difference")}`);
  if (unaligned > 0) {
    reasons.push(`move proof: ${plural(unaligned, "pair")} not lined up`);
  }
  if (stripErrors.length > 0) {
    reasons.push(`type strip: ${plural(stripErrors.length, "error")}`);
  }
  if (problems.length > 0) {
    reasons.push(
      `move proof: ${problems.length} base ${problems.length === 1 ? "test" : "tests"} not in exactly one head file`,
    );
  }
  const counts = [
    ...(stripErrors.length > 0
      ? [`${plural(stripErrors.length, "type strip error")}, not compared`]
      : []),
    ...(failures > 0 || (unaligned === 0 && stripErrors.length === 0)
      ? [plural(failures, "difference")]
      : []),
    ...(unaligned > 0 ? [`${unaligned} not lined up`] : []),
    `${tolerated} tolerated`,
    ...(advisory > 0 ? [`${advisory} advisory`] : []),
  ];
  const lines = [
    ...blocks,
    ...stripErrors.map((error) => `type strip error: ${error}`),
    ...problems,
    `move proof: ${plural(pairs, "pair")}, ${counts.join(", ")}`,
  ];
  return {
    ok: reasons.length === 0,
    text: `${lines.join("\n")}\n`,
    reasons,
    advisory,
    advisoryKinds:
      advisory > 0 && input.advisoryKinds
        ? advisoryKindsLine(input.advisoryKinds)
        : undefined,
  };
}
