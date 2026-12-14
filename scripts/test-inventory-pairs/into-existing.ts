// A move into a head file that already exists at the base ref (--into-existing),
// private to test-inventory-pairs.ts: headView reads the parent's local state.
// Each pair into it compares only the statements it claims
// (test-inventory-head-claims.ts), against only the head import bindings its
// moved code reads. The file's own code is compared with itself at base as one
// more whole-file pair, the destination, where dropping the import of a symbol
// that now lives in the file is part of the move; an added import fails unless
// the moved code reads every binding it brings, and a side-effect import fails.
import { localImportPath, targetOf } from "../test-inventory-import-order.ts";
import type {
  Binding,
  ImportDeclaration,
} from "../test-inventory-import-syntax.ts";
import type { Token } from "../test-inventory-lexer.ts";
import { headName } from "../test-inventory-method.ts";
import { nameReferences, type Side } from "../test-inventory-move.ts";
import { labelOf } from "../test-inventory-pair-label.ts";
import type { PairSources, PairSpec } from "../test-inventory-pairs.ts";
import { isSelection } from "../test-inventory-selection.ts";
import type { ParsedSource } from "../test-inventory-source.ts";
import type { HeadText } from "../test-inventory-type-strip.ts";

/** Checks each --into-existing and appends the destination pair of each existing head file. */
export function destinations(
  pairs: PairSpec[],
  sources: Pick<PairSources, "baseRef" | "readBase">,
): PairSpec[] {
  const into = pairs.filter((pair) => pair.intoExisting);
  for (const pair of into) {
    if (pair.symbols.length + pair.tests.length === 0 || pair.blocks.length) {
      throw new Error(
        `--into-existing needs a --symbol or --test on its --pair (not a --block): --pair ${pair.base}=${pair.head}`,
      );
    }
  }
  const heads = [...new Set(into.map((pair) => pair.head))];
  for (const head of heads) {
    const whole = pairs.find((p) => !isSelection(p) && p.head === head);
    if (whole) {
      throw new Error(
        `--into-existing already compares ${head} with itself at ${sources.baseRef}; drop --pair ${whole.base}=${whole.head}`,
      );
    }
    if (pairs.some((p) => p.base === head)) {
      throw new Error(
        `--into-existing: ${head} is also the base file of a --pair`,
      );
    }
    if (sources.readBase(head) === undefined) {
      throw new Error(
        `--into-existing: ${head} is not in ${sources.baseRef}; a new head file needs no --into-existing`,
      );
    }
    const unmarked = pairs.find((p) => p.head === head && !p.intoExisting);
    if (unmarked) {
      throw new Error(
        `--into-existing: every --pair into ${head} needs it; add it to --pair ${unmarked.base}=${unmarked.head}`,
      );
    }
  }
  return [
    ...pairs,
    ...heads.map((head) => ({
      base: head,
      head,
      symbols: [],
      tests: [],
      blocks: [],
      renames: [],
      intoExisting: true,
    })),
  ];
}

/** A destination pair: the whole-file pair of an existing head file with itself. */
const isDestination = (pair: PairSpec) =>
  pair.intoExisting === true && !isSelection(pair);

/** What one pair compares at head, and how its block is titled. */
export type HeadView = {
  side: Side;
  prepared: HeadText;
  /** For a destination pair: whether a removed import binding names a symbol moved in from its module. */
  movedIn?: (binding: Binding, declaration: ImportDeclaration) => boolean;
  /** For a destination pair: the names the code moved into it reads. */
  movedReads?: ReadonlySet<string>;
  title: string;
};

/**
 * The head side of a pair. A pair into an existing file sees only the head
 * imports its moved code reads; the destination answers for every other import
 * the file gained. Each pair of an existing file lists only the strip flags on
 * the lines of its own tokens.
 */
export function headView(
  pairs: PairSpec[],
  index: number,
  head: { side: Side; prepared: HeadText },
  claimed: ReadonlySet<Token> | undefined,
  baseOf: (path: string) => ParsedSource,
): HeadView {
  const pair = pairs[index] as PairSpec;
  const title = isDestination(pair)
    ? `existing code of ${pair.base}`
    : `pair ${index + 1}: ${labelOf(pair)}`;
  const view: HeadView = { side: head.side, prepared: head.prepared, title };
  if (!pair.intoExisting) return view;
  const own = head.side.tokens.filter((token) => !claimed?.has(token));
  const prepared = flagsOn(head.prepared, pair.head, own);
  if (isDestination(pair)) {
    const arrived = new Map<string, string>();
    for (const other of pairs) {
      if (other.head !== pair.head || !isSelection(other)) continue;
      for (const symbol of other.symbols) {
        arrived.set(headName(symbol), other.base);
      }
    }
    // The other pairs' claimed tokens are the code moved into this file.
    const moved = head.side.tokens.filter((token) => claimed?.has(token));
    return {
      ...view,
      prepared,
      movedIn: movedIn(arrived),
      movedReads: nameReferences(moved),
    };
  }
  const imports = importsOfMove(
    head.side.imports,
    baseOf(pair.head).imports,
    nameReferences(own),
  );
  return { ...view, prepared, side: { ...head.side, imports } };
}

/**
 * The head imports a pair into an existing file answers for: what its moved
 * code reads. A side-effect import binds nothing the moved code could read.
 */
function importsOfMove(
  head: ImportDeclaration[],
  before: ImportDeclaration[],
  reads: ReadonlySet<string>,
): ImportDeclaration[] {
  return head.flatMap((declaration) => {
    if (declaration.sideEffect) return [];
    const bindings = declaration.bindings.filter((binding) =>
      reads.has(binding.local),
    );
    if (bindings.length === 0) return [];
    // Comments on an import the file already had are its own code's.
    const existed = before.some((b) => targetOf(b) === targetOf(declaration));
    return [
      {
        ...declaration,
        bindings,
        comments: existed ? [] : declaration.comments,
      },
    ];
  });
}

// The strip flags on the lines of a pair's own tokens; each flag's detail reads
// `<head path>:<line>: <source line>`.
function flagsOn(prepared: HeadText, path: string, own: Token[]): HeadText {
  const lines = new Set<number>();
  for (const token of own) {
    for (let line = token.line; line <= token.endLine; line++) lines.add(line);
  }
  const lineOf = (detail = "") =>
    Number.parseInt(detail.slice(path.length + 1), 10);
  const flags = prepared.flags.filter((flag) => lines.has(lineOf(flag.detail)));
  return { ...prepared, flags };
}

// A binding of a name that moved into the file from the module it imported,
// under the same name: the move makes the import unnecessary.
const movedIn =
  (arrived: ReadonlyMap<string, string>) =>
  (binding: Binding, declaration: ImportDeclaration): boolean => {
    const from = localImportPath(declaration);
    return (
      from !== undefined &&
      arrived.get(binding.local) === from &&
      binding.imported.replace(/^type /, "") === binding.local
    );
  };
