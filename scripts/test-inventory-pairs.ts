// The move proof over explicitly paired files. A pair names a base file and a
// head file; for a seam or a split it also names the symbols or test titles that
// moved, so one base file can pair with several head files. Each pair is
// compared in order on both sides (test-inventory-move.ts); the titles of a base
// file that is split across head files are accounted for exactly once.
import {
  compareMove,
  type MoveComparison,
  type Side,
} from "./test-inventory-move.ts";
import {
  describePair,
  summarize,
  type MoveProof,
} from "./test-inventory-move-report.ts";
import {
  accountForTests,
  declaredIn,
  isSelection,
  remainderSide,
  selectStatements,
  sideOfStatements,
} from "./test-inventory-selection.ts";
import {
  parseSource,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export type { MoveProof };

export type PairSpec = {
  base: string;
  head: string;
  /** Top-level declarations moved from the base file; with `tests`, the selection. */
  symbols: string[];
  /** Titles of the top-level `test(` calls moved from the base file. */
  tests: string[];
};

export type PairSources = {
  baseRef: string;
  /** The file's text at the base ref, or undefined when it is not there. */
  readBase(path: string): string | undefined;
  /** The file's text in the working tree, or undefined when it is not there. */
  readHead(path: string): string | undefined;
};

// The only place the text compared on the head side is prepared. It is the text
// as written today; a pre-step that strips types from a `.ts` head belongs here.
export function headSourceText(_path: string, text: string): string {
  return text;
}

export function proveMoves(pairs: PairSpec[], sources: PairSources): MoveProof {
  const readHead = (path: string) => {
    const text = sources.readHead(path);
    return text === undefined ? undefined : headSourceText(path, text);
  };
  const parsedBases = new Map<string, ParsedSource>();
  const baseOf = (path: string): ParsedSource => {
    const cached = parsedBases.get(path);
    if (cached) return cached;
    const text = sources.readBase(path);
    if (text === undefined) {
      throw new Error(`${path} is not in ${sources.baseRef}`);
    }
    const parsed = parseSource(path, text);
    parsedBases.set(path, parsed);
    return parsed;
  };
  const headOf = (path: string) => {
    const text = readHead(path);
    if (text === undefined) {
      throw new Error(`${path} is not in the working tree`);
    }
    return wholeSide([{ path, text }]);
  };
  // A whole-file pair renames its base file, so an import of it may follow.
  const renames = new Map(
    pairs.filter((p) => !isSelection(p)).map((p) => [p.base, p.head])
  );
  const run = new Tally();
  const taken = new Map<string, Set<Statement>>();
  const targets = new Map<string, Map<string, string>>();
  const selected = pairs.map((pair) => {
    const parsed = baseOf(pair.base);
    if (!isSelection(pair)) return undefined;
    const statements = selectStatements(parsed, pair);
    const all = taken.get(pair.base) ?? new Set<Statement>();
    const byName =
      targets.get(pair.base) ??
      new Map(declaredIn([parsed]).map((name) => [name, pair.base]));
    for (const statement of statements) {
      all.add(statement);
      for (const name of statement.symbols) byName.set(name, pair.head);
    }
    taken.set(pair.base, all);
    targets.set(pair.base, byName);
    return statements;
  });
  pairs.forEach((pair, index) => {
    const parsed = baseOf(pair.base);
    const head = headOf(pair.head);
    const statements = selected[index];
    const base = statements
      ? sideOfStatements(parsed, statements)
      : remainderSide(parsed, new Set());
    const result = compareMove(base, head.side, {
      renames,
      lookup: statements !== undefined,
      elsewhere: [],
      declarationTargets: targets.get(pair.base) ?? new Map(),
    });
    run.add(
      `pair ${index + 1}: ${label(pair)} -> ${pair.head}`,
      result,
      [parsed],
      head.parsed
    );
  });
  // What a seam or split leaves behind is compared like what it moves.
  for (const [path, statements] of taken) {
    const parsed = baseOf(path);
    const text = readHead(path);
    const head = text === undefined ? undefined : wholeSide([{ path, text }]);
    const result = compareMove(
      remainderSide(parsed, statements),
      head?.side ?? { tokens: [], imports: [] },
      {
        renames,
        lookup: false,
        declarationTargets: targets.get(path) ?? new Map(),
        elsewhere: pairs
          .filter((p) => p.base === path)
          .flatMap((p) => headOf(p.head).side.imports),
      }
    );
    const where = head ? path : `${path} (deleted at head)`;
    run.add(
      `remainder of ${path} -> ${where}`,
      result,
      [parsed],
      head?.parsed ?? []
    );
  }
  const problems = accountForTests(pairs, sources.readBase, readHead);
  return run.summary(problems, pairs.length);
}

// Counts and text of the compared blocks of one proof.
export class Tally {
  blocks: string[] = [];
  failures = 0;
  tolerated = 0;
  unaligned = 0;

  add(
    title: string,
    result: MoveComparison,
    baseParsed: ParsedSource[],
    headParsed: ParsedSource[]
  ): void {
    const failures = result.findings.filter((f) => f.fails).length;
    this.failures += failures;
    this.tolerated += result.findings.length - failures;
    if (result.unaligned) this.unaligned += 1;
    this.blocks.push(describePair(title, result, baseParsed, headParsed));
  }

  summary(problems: string[], pairs: number): MoveProof {
    return summarize({
      blocks: this.blocks,
      problems,
      failures: this.failures,
      tolerated: this.tolerated,
      pairs,
      unaligned: this.unaligned,
    });
  }
}

export function wholeSide(files: { path: string; text: string }[]): {
  side: Side;
  parsed: ParsedSource[];
} {
  const parsed = files.map((file) => parseSource(file.path, file.text));
  return {
    parsed,
    side: {
      tokens: parsed.flatMap((p) => [
        ...p.statements.flatMap((s) => s.tokens),
        ...p.trailing,
      ]),
      imports: parsed.flatMap((p) => p.imports),
      declared: declaredIn(parsed),
    },
  };
}

function label(pair: PairSpec): string {
  const parts = [
    pair.symbols.length > 0 ? `symbols ${pair.symbols.join(", ")}` : "",
    pair.tests.length > 0
      ? `tests ${pair.tests.map((t) => JSON.stringify(t)).join(", ")}`
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? `${pair.base} (${parts.join("; ")})` : pair.base;
}
