// A block moved out of a function (a seam of `executeRun`, say) rather than a
// whole top-level declaration. `--block "<function>: <first> .. <last>"` selects
// the body statements of the function from the one that starts with <first> to
// the one that starts with <last>; `<function> > try: ...` selects them inside
// the body of the function's one `try` instead. Its two comparisons live in
// test-inventory-block-extraction.ts (the block against the head function that
// now holds it) and test-inventory-block-source.ts (the source function against
// its remainder).
import { onlyTry, tryList } from "./test-inventory-block-nested.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import {
  groupStatements,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export type BlockSpec = {
  /** The top-level function the block was taken from. */
  symbol: string;
  /** Set for a block taken from inside the body of the function's one `try`. */
  within?: "try";
  /** Source text the block's first statement starts with. */
  first: string;
  /** Source text the block's last statement starts with. */
  last: string;
};

/** A declared substitution: the block reads `to` where the source read `from`. */
export type Substitution = { from: string; to: string };

export type Block = {
  spec: BlockSpec;
  /** The declaration of the source function. */
  declaration: Statement;
  /** Every statement of the source function body. */
  inner: Statement[];
  /** The statement list the block was selected from: `inner`, or a `try` body. */
  list: Statement[];
  /** The `try` statement whose body is `list`, for a nested block. */
  container?: Statement;
  /** Index in `list` of the first and last statement of the block. */
  start: number;
  end: number;
  statements: Statement[];
  tokens: Token[];
  /** The head function the block was found in, once the extraction is compared. */
  callee?: string;
};

export type FunctionBody = {
  name: string;
  declaration: Statement;
  inner: Statement[];
};

const SYNTAX =
  "--block takes <function>: <first statement> [.. <last statement>]";

/** `<function>: <first> .. <last>`; with no `..`, the block is one statement. */
export function parseBlockSpec(value: string): BlockSpec {
  const at = value.indexOf(":");
  const [symbol = "", ...path] = value
    .slice(0, at)
    .split(">")
    .map((part) => part.trim());
  if (at < 0 || !/^[\w$]+$/.test(symbol)) throw new Error(SYNTAX);
  if (path.length > 1 || (path[0] !== undefined && path[0] !== "try")) {
    throw new Error(
      `--block path \`${[symbol, ...path].join(" > ")}\` is not a statement list; the only path is \`${symbol} > try\``
    );
  }
  const ends = value
    .slice(at + 1)
    .split(/\s+\.\.\s+/)
    .map((end) => end.trim());
  const [first, last = first] = ends;
  if (ends.length > 2 || !first || !last) throw new Error(SYNTAX);
  return path.length > 0
    ? { symbol, within: "try", first, last }
    : { symbol, first, last };
}

const PATH = /^[\w$]+(\.[\w$]+)*$/;

export function parseSubstitution(value: string): Substitution {
  const at = value.indexOf("=");
  const [from, to] = [value.slice(0, at).trim(), value.slice(at + 1).trim()];
  if (at <= 0 || !PATH.test(from) || !PATH.test(to)) {
    throw new Error(
      "--rename takes <from>=<to>, each an identifier or a dotted path"
    );
  }
  return { from, to };
}

const CONFLICT = (symbol: string) =>
  `block in ${symbol}: the whole function is also selected by --symbol`;

/** A block's function may not also be moved whole, by any pair of its base. */
export function guardBlockConflicts(
  pairs: {
    base: string;
    symbols: string[];
    tests: string[];
    blocks: BlockSpec[];
  }[]
): void {
  for (const pair of pairs) {
    for (const { symbol } of pair.blocks) {
      if (
        pairs.some((p) => p.base === pair.base && p.symbols.includes(symbol))
      ) {
        throw new Error(CONFLICT(symbol));
      }
    }
    if (pair.blocks.length > 0 && pair.symbols.length + pair.tests.length > 0) {
      throw new Error("--block cannot share a --pair with --symbol or --test");
    }
  }
}

export function selectBlocks(
  parsed: ParsedSource,
  pair: { base: string; blocks: BlockSpec[] }
): Block[] {
  return pair.blocks.map((spec) => {
    const body = functionsOf(parsed).find((f) => f.name === spec.symbol);
    if (!body) {
      throw new Error(
        `block function ${spec.symbol} is not declared at top level in ${pair.base}`
      );
    }
    const { declaration, inner } = body;
    const container = spec.within
      ? onlyTry(inner, spec.symbol, pair.base)
      : undefined;
    const list = container ? tryList(container, parsed.text) : inner;
    const label = container ? `${spec.symbol} > try` : spec.symbol;
    const place = `in the ${container ? "try block" : "body"} of ${spec.symbol} in ${pair.base}`;
    const first = matching(list, spec.first, "start", label, place);
    const rest = list.slice(first);
    const last =
      spec.last === spec.first
        ? 0
        : matching(rest, spec.last, "end", label, place);
    const statements = rest.slice(0, last + 1);
    return {
      spec,
      declaration,
      inner,
      list,
      ...(container ? { container } : {}),
      start: first,
      end: first + last,
      statements,
      tokens: statements.flatMap((s) => s.tokens),
    };
  });
}

/** A source statement can belong to only one block across all pairs of a file. */
export function guardBlockOverlaps(path: string, blocks: Block[]): void {
  const overlap = ({ spec }: Block) => {
    throw new Error(
      `overlapping --block selections in ${spec.symbol} in ${path}: "${spec.first}" starts in an already selected block`
    );
  };
  // A list is its own scope: the function body, or the body of its `try`.
  const ends = new Map<Token | Statement, number>();
  for (const block of blocks.toSorted((a, b) => a.start - b.start)) {
    const scope = block.container?.code[0] ?? block.declaration;
    if ((ends.get(scope) ?? -1) >= block.start) overlap(block);
    ends.set(scope, block.end);
  }
  // A nested block may not sit inside a run that selects its whole `try`.
  for (const nested of blocks.filter((block) => block.container)) {
    const at = nested.inner.findIndex(
      (statement) => statement.code[0] === nested.container?.code[0]
    );
    const covering = blocks.some(
      (block) =>
        !block.container &&
        block.declaration === nested.declaration &&
        block.start <= at &&
        at <= block.end
    );
    if (covering) overlap(nested);
  }
}

/** The top-level function declarations of a file, with their body statements. */
export function functionsOf(parsed: ParsedSource): FunctionBody[] {
  return parsed.statements.flatMap((declaration) => {
    const { code } = declaration;
    const keyword = code.findIndex((t) => t.text === "function");
    const params = code.findIndex((t) => t.text === "(");
    const name = declaration.symbols[0];
    if (name === undefined || keyword < 0 || keyword > params) return [];
    let depth = 0;
    let open: Token | undefined;
    for (const [index, token] of code.entries()) {
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth -= 1;
      else if (
        token.text === "{" &&
        depth === 0 &&
        code[index - 1]?.text === ")"
      ) {
        open = token;
        break;
      }
    }
    const close = code.at(-1);
    if (!open || close?.text !== "}") return [];
    const inside = declaration.tokens.slice(
      declaration.tokens.indexOf(open) + 1,
      declaration.tokens.indexOf(close)
    );
    return [
      {
        name,
        declaration,
        inner: groupStatements(inside, parsed.text).statements,
      },
    ];
  });
}

function matching(
  statements: Statement[],
  anchor: string,
  end: "start" | "end",
  symbol: string,
  place: string
): number {
  const keys = lex(anchor, "block")
    .filter((token) => token.kind !== "comment")
    .map((token) => token.key);
  const found = statements.flatMap((statement, index) =>
    keys.length > 0 && keys.every((key, i) => statement.code[i]?.key === key)
      ? [index]
      : []
  );
  const where = end === "start" ? place : `after the block start in ${symbol}`;
  const name = `block ${end} \`${anchor}\``;
  if (found.length === 0) {
    throw new Error(`${name} matches no statement ${where}`);
  }
  if (found.length > 1) {
    throw new Error(
      `${name} matches ${found.length} statements ${where}; lengthen it`
    );
  }
  return found[0] as number;
}
