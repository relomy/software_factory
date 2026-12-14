// The comparison behind the test inventory proof: test inventories as multisets.
// The check that a move changed nothing else is test-inventory-pairs.ts.
import type { Outcome } from "./test-inventory-reporter.ts";

export type Entry = { names: string[]; outcome: Outcome };
export type Counted = Entry & { count: number };

export function compareInventories(
  base: Entry[],
  head: Entry[],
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
  other: Map<string, Counted>,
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
        [outcome, entries.filter((e) => e.outcome === outcome).length] as const,
    )
    .filter(([, n]) => n > 0)
    .map(([outcome, n]) => `${n} ${outcome}`);
  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${entries.length} tests${detail}`;
}

function listDifference(
  lines: string[],
  title: string,
  items: Counted[],
): void {
  if (items.length === 0) return;
  const total = items.reduce((sum, item) => sum + item.count, 0);
  lines.push(`${title} (${total}):`);
  for (const item of items)
    lines.push(`  ${item.count}× [${item.outcome}] ${name(item)}`);
}
