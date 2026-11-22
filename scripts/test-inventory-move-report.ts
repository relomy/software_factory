// The text of a move proof: one block per pair listing tolerated additions and
// every difference with its source lines, then a summary and the reasons a run
// fails.
import type { Finding, MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";

export type MoveProof = { ok: boolean; text: string; reasons: string[] };

/** Differences listed per pair; the count in the summary stays complete. */
const MAX_LISTED = 40;

export function describePair(
  number: number,
  baseLabel: string,
  headLabel: string,
  result: MoveComparison,
  baseParsed: ParsedSource[],
  headParsed: ParsedSource[]
): string {
  const lines = [`pair ${number}: ${baseLabel} -> ${headLabel}`];
  const order = [
    "added export",
    "added import",
    "import names edit",
    "removed import",
  ];
  const tolerated = result.findings.filter((f) => !f.fails);
  const summary = order
    .map(
      (name) =>
        [name, tolerated.filter((f) => f.label === name).length] as const
    )
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}${n > 1 ? "s" : ""}`);
  if (summary.length > 0) lines.push(`  tolerated: ${summary.join(", ")}`);
  const baseLines = linesByFile(baseParsed);
  const headLines = linesByFile(headParsed);
  const failing = result.findings.filter((f) => f.fails);
  for (const finding of [...tolerated, ...failing.slice(0, MAX_LISTED)]) {
    const detail = finding.detail ? ` ${finding.detail}` : "";
    lines.push(`${finding.fails ? "  " : "    "}[${finding.label}]${detail}`);
    lines.push(
      ...sideLines("-", finding.removed, baseLines),
      ...sideLines("+", finding.added, headLines)
    );
  }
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
  text: Map<string, string[]>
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

export function summarize(
  blocks: string[],
  problems: string[],
  failures: number,
  tolerated: number,
  pairs: number
): MoveProof {
  const unaligned = blocks.some((block) =>
    block.includes("nothing is lined up")
  );
  const reasons: string[] = [];
  if (failures > 0 || unaligned) {
    reasons.push(
      `move proof: ${failures} ${failures === 1 ? "difference" : "differences"}`
    );
  }
  if (problems.length > 0) {
    reasons.push(
      `move proof: ${problems.length} base ${problems.length === 1 ? "test" : "tests"} not in exactly one head file`
    );
  }
  const lines = [
    ...blocks,
    ...problems,
    `move proof: ${pairs} ${pairs === 1 ? "pair" : "pairs"}, ${failures} ${failures === 1 ? "difference" : "differences"}, ${tolerated} tolerated`,
  ];
  return { ok: reasons.length === 0, text: `${lines.join("\n")}\n`, reasons };
}
