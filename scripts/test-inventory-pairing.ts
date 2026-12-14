// Which base file a head file continues, for `--pure-move` without pairs, and
// where its code starts in the base. Code decides when the file has any: a
// module keeps its own imports wherever its path moved. A file of imports alone
// has no code to follow, so Git's detected rename decides, then the same path.
// A pairing that code or imports leave open fails with a finding instead of
// guessing; an explicit `--pair` resolves it.
import type { Finding } from "./test-inventory-finding.ts";
import type { ImportDeclaration } from "./test-inventory-import-syntax.ts";
import { firstRequests } from "./test-inventory-import-order.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { wholeSide } from "./test-inventory-selection.ts";

type HeadFile = ReturnType<typeof wholeSide>;

/** Everything the pairing reads from the base side. */
export type BaseSide = {
  body: Token[];
  keys: string[];
  paths: ReadonlySet<string>;
  imports: ImportDeclaration[];
};

/** Tokens a code run must share with a base file to count as taken from it. */
const NEEDLE = 12;

export type Pairing = { origin?: string; at: number; findings: Finding[] };

export function pairHead(
  head: HeadFile,
  base: BaseSide,
  renames: ReadonlyMap<string, string>,
): Pairing {
  const path = head.parsed[0]?.file ?? "(none)";
  const keys = head.side.tokens
    .filter((token) => token.role !== "export")
    .map((token) => token.key);
  const starts = startsOf(keys.slice(0, NEEDLE), base.keys);
  const files = starts.map((at) => base.body[at]?.file ?? "");
  if (starts.length > 0) {
    const named = starts.find((_, i) => files[i] === path);
    const at = named ?? starts[0] ?? 0;
    const origin = base.body[at]?.file ?? "";
    const sources = [...new Set(files)];
    const ambiguous = named === undefined && sources.length > 1;
    const merged = ambiguous ? [] : otherSources(keys, base, origin);
    const detail = ambiguous
      ? `${path}: its code starts in ${sources.join(", ")} and none has its path`
      : `${path}: its code comes from ${[origin, ...merged].join(", ")}`;
    return {
      origin,
      at,
      findings:
        ambiguous || merged.length > 0
          ? [finding(ambiguous ? "ambiguous pairing" : "merged files", detail)]
          : [],
    };
  }
  const renamed = renames.get(path);
  const origin = [renamed, path].find(
    (candidate) => candidate !== undefined && base.paths.has(candidate),
  );
  const sharing =
    origin === undefined ? sharesImports(head, base, renames) : [];
  return {
    origin,
    at: base.keys.length,
    findings:
      sharing.length > 0
        ? [
            finding(
              "ambiguous pairing",
              `${path}: no origin, and it shares imports with ${sharing.join(", ")}`,
            ),
          ]
        : [],
  };
}

const finding = (label: string, detail: string): Finding => ({
  label,
  fails: true,
  detail: `${detail}; an explicit --pair resolves it`,
  removed: [],
  added: [],
});

function startsOf(needle: string[], keys: string[]): number[] {
  const starts: number[] = [];
  for (
    let at = 0;
    needle.length > 0 && at + needle.length <= keys.length;
    at += 1
  ) {
    if (needle.every((key, i) => keys[at + i] === key)) starts.push(at);
  }
  return starts;
}

// Base files other than `origin` that supply a whole file's code, or a run of
// NEEDLE tokens, of the head file. Runs are the longest the base offers, so a
// head file that continues one base file draws nothing from another.
function otherSources(
  head: string[],
  base: BaseSide,
  origin: string,
): string[] {
  const sizes = new Map<string, number>();
  for (const token of base.body) {
    sizes.set(token.file, (sizes.get(token.file) ?? 0) + 1);
  }
  const found = new Set<string>();
  for (let i = 0; i < head.length;) {
    let length = 0;
    let best: Set<string>[] = [];
    for (let at = 0; at < base.keys.length; at += 1) {
      let n = 0;
      while (head[i + n] !== undefined && head[i + n] === base.keys[at + n]) {
        n += 1;
      }
      if (n === 0 || n < length) continue;
      const counts = new Map<string, number>();
      for (const token of base.body.slice(at, at + n)) {
        counts.set(token.file, (counts.get(token.file) ?? 0) + 1);
      }
      const supplied = new Set(
        [...counts]
          .filter(([file, c]) => c >= Math.min(NEEDLE, sizes.get(file) ?? 0))
          .map(([file]) => file),
      );
      if (n > length) best = [];
      length = n;
      best.push(supplied);
    }
    i += Math.max(length, 1);
    if (best.some((supplied) => [...supplied].every((f) => f === origin)))
      continue;
    for (const file of best[0] ?? []) if (file !== origin) found.add(file);
  }
  return [...found].sort();
}

// Base files that import at least two of the targets the head file imports.
function sharesImports(
  head: HeadFile,
  base: BaseSide,
  renames: ReadonlyMap<string, string>,
): string[] {
  const wanted = new Set<string>();
  for (const targets of firstRequests(head.side.imports).values()) {
    for (const target of targets.keys()) wanted.add(target);
  }
  return [...firstRequests(base.imports, renames)]
    .filter(
      ([, targets]) =>
        [...targets.keys()].filter((t) => wanted.has(t)).length >= 2,
    )
    .map(([file]) => file)
    .sort();
}
