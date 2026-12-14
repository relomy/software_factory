// Which part of a base file a pair moved: the statements that declare the
// selected symbols or hold the selected test titles. The rest of the file is its
// remainder, and every base test title is accounted for across the head files.
import type { Block } from "./test-inventory-block.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { isMethodSymbol, memberNames } from "./test-inventory-method.ts";
import type { Side } from "./test-inventory-move.ts";
import {
  parseSource,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export function isSelection(pair: PairSpec): boolean {
  return (
    pair.symbols.length > 0 || pair.tests.length > 0 || pair.blocks.length > 0
  );
}

/** The statements of the base file that the pair names; every name must exist. */
export function selectStatements(
  parsed: ParsedSource,
  pair: PairSpec,
): Statement[] {
  for (const symbol of pair.symbols.filter((s) => !isMethodSymbol(s))) {
    if (!parsed.statements.some((s) => s.symbols.includes(symbol))) {
      throw new Error(
        `symbol ${symbol} is not declared at top level in ${pair.base}`,
      );
    }
  }
  for (const title of pair.tests) {
    if (!parsed.statements.some((s) => s.titles.includes(title))) {
      throw new Error(
        `test ${JSON.stringify(title)} is not a top-level test (or a test in a top-level loop) in ${pair.base}`,
      );
    }
  }
  return parsed.statements.filter(
    (s) =>
      s.symbols.some((name) => pair.symbols.includes(name)) ||
      s.titles.some((title) => pair.tests.includes(title)),
  );
}

/** The selected statements and blocks; the base file's imports are only a lookup. */
export function sideOfStatements(
  parsed: ParsedSource,
  statements: Statement[],
  blocks: Block[] = [],
): Side {
  const tokens = statements.flatMap((s) => s.tokens);
  return {
    tokens:
      blocks.length === 0
        ? tokens
        : [...tokens, ...blocks.flatMap((b) => b.tokens)].sort(
            (a, b) => a.start - b.start,
          ),
    imports: parsed.imports,
    declared: [...declaredIn([parsed]), ...memberNames(parsed)],
  };
}

/** The base file minus every statement and block some pair took, with its own imports. */
export function remainderSide(
  parsed: ParsedSource,
  taken: Set<Statement>,
  blocks: Block[] = [],
): Side {
  const gone = new Set(blocks.flatMap((b) => b.tokens));
  return {
    tokens: [
      ...parsed.statements
        .filter((s) => !taken.has(s))
        .flatMap((s) => s.tokens),
      ...parsed.trailing,
    ].filter((token) => !gone.has(token)),
    imports: parsed.imports,
    declared: [...declaredIn([parsed]), ...memberNames(parsed)],
  };
}

export function declaredIn(files: ParsedSource[]): string[] {
  return files.flatMap((p) => p.statements.flatMap((s) => s.symbols));
}

export type TextOf = (path: string) => string | undefined;

// Every title of a base file that was split by test title must end up in
// exactly one head file: one of the pairs' head files, or the base file itself
// when it still exists with its remaining tests.
export function accountForTests(
  pairs: PairSpec[],
  readBase: TextOf,
  readHead: TextOf,
): string[] {
  const problems: string[] = [];
  const bases = [
    ...new Set(pairs.filter((p) => p.tests.length > 0).map((p) => p.base)),
  ];
  for (const base of bases) {
    const text = readBase(base);
    if (text === undefined) continue;
    const locations = [
      ...new Set(pairs.filter((p) => p.base === base).map((p) => p.head)),
    ];
    if (!locations.includes(base) && readHead(base) !== undefined) {
      locations.push(base);
    }
    const titlesAt = new Map(
      locations.map((path) => [path, titlesOf(path, readHead(path))]),
    );
    for (const title of new Set(titlesOf(base, text))) {
      const where = locations.filter((path) =>
        titlesAt.get(path)?.includes(title),
      );
      const name = `test ${JSON.stringify(title)} (${base})`;
      if (where.length === 0) problems.push(`${name} appears in no head file`);
      else if (where.length > 1) {
        problems.push(
          `${name} appears in more than one head file: ${where.join(", ")}`,
        );
      }
    }
  }
  return problems;
}

function titlesOf(path: string, text: string | undefined): string[] {
  if (text === undefined) return [];
  return parseSource(path, text).statements.flatMap((s) => s.titles);
}

/** A side of whole files: every statement and trailing comment, in order. */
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
      declared: [...declaredIn(parsed), ...parsed.flatMap(memberNames)],
    },
  };
}
