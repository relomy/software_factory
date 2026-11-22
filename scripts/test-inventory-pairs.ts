// The move proof over explicitly paired files. A pair names a base file and a
// head file; for a seam or a split it also names the symbols or test titles that
// moved, so one base file can pair with several head files. Each pair is
// compared in order on both sides (test-inventory-move.ts); the titles of a base
// file that is split across head files are accounted for exactly once.
import { compareMove, type Finding, type Side } from "./test-inventory-move.ts";
import {
  describePair,
  summarize,
  type MoveProof,
} from "./test-inventory-move-report.ts";

export type { MoveProof };
import {
  parseSource,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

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

type SourceFile = { path: string; text: string };

// The only place the text compared on the head side is prepared. It is the text
// as written today; a pre-step that strips types from a `.ts` head belongs here.
export function headSourceText(_path: string, text: string): string {
  return text;
}

export function proveMoves(pairs: PairSpec[], sources: PairSources): MoveProof {
  const blocks: string[] = [];
  const problems: string[] = [];
  let failures = 0;
  let tolerated = 0;
  pairs.forEach((pair, index) => {
    const base = sources.readBase(pair.base);
    if (base === undefined) {
      throw new Error(`${pair.base} is not in ${sources.baseRef}`);
    }
    const head = sources.readHead(pair.head);
    if (head === undefined) {
      throw new Error(`${pair.head} is not in the working tree`);
    }
    const parsedBase = parseSource(pair.base, base);
    const headSide = wholeSide([
      { path: pair.head, text: headSourceText(pair.head, head) },
    ]);
    const result = compareMove(
      sideOf(selected(parsedBase, pair)),
      headSide.side
    );
    const counts = count(result.findings);
    failures += counts.failures;
    tolerated += counts.tolerated;
    blocks.push(
      describePair(
        index + 1,
        label(pair),
        pair.head,
        result,
        [parsedBase],
        headSide.parsed
      )
    );
  });
  problems.push(...accountForTests(pairs, sources));
  return summarize(blocks, problems, failures, tolerated, pairs.length);
}

// `--pure-move` without pairs: all scoped files at base against all scoped files
// at head. The base files are in path order. The order of statements across
// separate modules is not observable, so each head file takes the place where
// its code starts in the base; the order inside every file is still compared.
export function proveScopedMove(
  base: SourceFile[],
  head: SourceFile[]
): MoveProof {
  const baseSide = wholeSide(base);
  const baseKeys = baseSide.side.tokens.map((token) => token.key);
  const heads = head
    .map((file) =>
      wholeSide([{ ...file, text: headSourceText(file.path, file.text) }])
    )
    .map((side, index) => ({ side, index, at: startsAt(baseKeys, side.side) }))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const headSide = {
    side: {
      tokens: heads.flatMap(({ side }) => side.side.tokens),
      imports: heads.flatMap(({ side }) => side.side.imports),
    },
    parsed: heads.flatMap(({ side }) => side.parsed),
  };
  const result = compareMove(baseSide.side, headSide.side);
  const counts = count(result.findings);
  const name = (paths: string[]) => paths.join(", ") || "(none)";
  return summarize(
    [
      describePair(
        1,
        name(base.map((f) => f.path)),
        name(headSide.parsed.map((p) => p.file)),
        result,
        baseSide.parsed,
        headSide.parsed
      ),
    ],
    [],
    counts.failures,
    counts.tolerated,
    1
  );
}

// Where the first tokens of a head file occur in the base, or past its end.
function startsAt(baseKeys: string[], head: Side): number {
  const needle = head.tokens
    .filter((token) => token.role !== "export")
    .slice(0, 12)
    .map((token) => token.key);
  if (needle.length === 0) return baseKeys.length;
  for (let at = 0; at + needle.length <= baseKeys.length; at += 1) {
    if (needle.every((key, i) => baseKeys[at + i] === key)) return at;
  }
  return baseKeys.length;
}

function wholeSide(files: SourceFile[]): {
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
    },
  };
}

type Selection = { parsed: ParsedSource; statements?: Statement[] };

function selected(parsed: ParsedSource, pair: PairSpec): Selection {
  if (pair.symbols.length === 0 && pair.tests.length === 0) return { parsed };
  for (const symbol of pair.symbols) {
    if (!parsed.statements.some((s) => s.symbols.includes(symbol))) {
      throw new Error(
        `symbol ${symbol} is not declared at top level in ${pair.base}`
      );
    }
  }
  for (const title of pair.tests) {
    if (!parsed.statements.some((s) => s.title === title)) {
      throw new Error(
        `test ${JSON.stringify(title)} is not a top-level test in ${pair.base}`
      );
    }
  }
  return {
    parsed,
    statements: parsed.statements.filter(
      (s) =>
        s.symbols.some((name) => pair.symbols.includes(name)) ||
        (s.title !== undefined && pair.tests.includes(s.title))
    ),
  };
}

function sideOf(selection: Selection): Side {
  const { parsed, statements } = selection;
  if (!statements) {
    return {
      tokens: [
        ...parsed.statements.flatMap((s) => s.tokens),
        ...parsed.trailing,
      ],
      imports: parsed.imports,
    };
  }
  return { tokens: statements.flatMap((s) => s.tokens), imports: [] };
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

function count(findings: Finding[]): { failures: number; tolerated: number } {
  const failures = findings.filter((finding) => finding.fails).length;
  return { failures, tolerated: findings.length - failures };
}

// Every title of a base file that was split by test title must end up in
// exactly one head file: one of the pairs' head files, or the base file itself
// when it still exists with its remaining tests.
function accountForTests(pairs: PairSpec[], sources: PairSources): string[] {
  const problems: string[] = [];
  const bases = [
    ...new Set(pairs.filter((p) => p.tests.length > 0).map((p) => p.base)),
  ];
  for (const base of bases) {
    const text = sources.readBase(base);
    if (text === undefined) continue;
    const locations = [
      ...new Set(pairs.filter((p) => p.base === base).map((p) => p.head)),
    ];
    if (!locations.includes(base) && sources.readHead(base) !== undefined) {
      locations.push(base);
    }
    const titlesAt = new Map(
      locations.map((path) => [path, titlesOf(path, sources.readHead(path))])
    );
    for (const title of new Set(titlesOf(base, text))) {
      const where = locations.filter((path) =>
        titlesAt.get(path)?.includes(title)
      );
      const name = `test ${JSON.stringify(title)} (${base})`;
      if (where.length === 0) problems.push(`${name} appears in no head file`);
      else if (where.length > 1) {
        problems.push(
          `${name} appears in more than one head file: ${where.join(", ")}`
        );
      }
    }
  }
  return problems;
}

function titlesOf(path: string, text: string | undefined): string[] {
  if (text === undefined) return [];
  return parseSource(path, text).statements.flatMap((s) =>
    s.title === undefined ? [] : [s.title]
  );
}
