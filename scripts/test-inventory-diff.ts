// The comparisons behind the test inventory proof: test inventories as
// multisets, and the line-level check that a move changed nothing else.
import type { Outcome } from "./test-inventory-reporter.ts";

export type Entry = { names: string[]; outcome: Outcome };
export type Counted = Entry & { count: number };

export function compareInventories(
  base: Entry[],
  head: Entry[]
): { missing: Counted[]; added: Counted[] } {
  const baseCounts = tally(base);
  const headCounts = tally(head);
  return {
    missing: surplus(baseCounts, headCounts),
    added: surplus(headCounts, baseCounts),
  };
}

export function formatReport(input: {
  baseLabel: string;
  base: Entry[];
  head: Entry[];
}): {
  equal: boolean;
  text: string;
  missing: Counted[];
  added: Counted[];
} {
  const { missing, added } = compareInventories(input.base, input.head);
  const lines = [
    `base ${input.baseLabel}: ${describeCounts(input.base)}`,
    `head working tree: ${describeCounts(input.head)}`,
  ];
  listDifference(lines, "missing at head", missing);
  listDifference(lines, "added at head", added);
  const equal = missing.length === 0 && added.length === 0;
  if (equal) lines.push("no difference");
  return { equal, text: `${lines.join("\n")}\n`, missing, added };
}

// Every line a move adds must match a line it removes. Equivalent to a
// multiset check of the head lines against the base lines: unchanged lines
// cancel, moved lines cancel across places. Import lines and blank lines are
// dropped, leading whitespace is ignored, and a leading `export ` is stripped,
// since splits add or change them. This can hide a changed string value when a
// continuation line in a multi-line template literal is dedented. Reported
// unmatched lines retain their text.
export function unmatchedAddedLines(base: string, head: string): string[] {
  const available = new Map<string, number>();
  for (const { key: normalized } of significantLines(base)) {
    available.set(normalized, (available.get(normalized) ?? 0) + 1);
  }
  const unmatched: string[] = [];
  for (const { key: normalized, text } of significantLines(head)) {
    const left = available.get(normalized) ?? 0;
    if (left > 0) available.set(normalized, left - 1);
    else unmatched.push(text);
  }
  return unmatched;
}

function significantLines(source: string): { key: string; text: string }[] {
  const kept: { key: string; text: string }[] = [];
  let inImport = false;
  for (const line of source.split("\n")) {
    if (inImport) {
      inImport = !endsImport(line);
      continue;
    }
    if (/^\s*import\b(?!\s*[(.])/.test(line)) {
      inImport = !endsImport(line);
      continue;
    }
    if (line.trim() === "") continue;
    kept.push({
      key: line.trimStart().replace(/^export /, ""),
      text: line,
    });
  }
  return kept;
}

// An import statement ends on the line that names its module specifier.
function endsImport(line: string): boolean {
  return /["'][^"']*["']\s*(with\s*\{[^}]*\}\s*)?;?\s*$/.test(line);
}

function key({ names, outcome }: Entry): string {
  return JSON.stringify([outcome, ...names]);
}

function tally(entries: Entry[]): Map<string, Counted> {
  const counts = new Map<string, Counted>();
  for (const entry of entries) {
    const existing = counts.get(key(entry));
    if (existing) existing.count += 1;
    else counts.set(key(entry), { ...entry, count: 1 });
  }
  return counts;
}

function surplus(
  from: Map<string, Counted>,
  other: Map<string, Counted>
): Counted[] {
  const result: Counted[] = [];
  for (const [k, entry] of from) {
    const count = entry.count - (other.get(k)?.count ?? 0);
    if (count > 0) result.push({ ...entry, count });
  }
  return result.sort((a, b) => name(a).localeCompare(name(b)));
}

function name(entry: Entry): string {
  return entry.names.join(" > ");
}

function describeCounts(entries: Entry[]): string {
  const parts = (["fail", "skip", "todo"] as const)
    .map(
      (outcome) =>
        [outcome, entries.filter((e) => e.outcome === outcome).length] as const
    )
    .filter(([, n]) => n > 0)
    .map(([outcome, n]) => `${n} ${outcome}`);
  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${entries.length} tests${detail}`;
}

function listDifference(
  lines: string[],
  title: string,
  items: Counted[]
): void {
  if (items.length === 0) return;
  const total = items.reduce((sum, item) => sum + item.count, 0);
  lines.push(`${title} (${total}):`);
  for (const item of items)
    lines.push(`  ${item.count}× [${item.outcome}] ${name(item)}`);
}
