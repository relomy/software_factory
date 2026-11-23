// A block moved out of a function (a seam of `executeRun`, say) rather than a
// whole top-level declaration. `--block <function>: <first> .. <last>` selects
// the statements of the function body from the one that starts with <first> to
// the one that starts with <last>; they are compared with the head file that now
// holds them. What the function keeps is compared as its remainder: code added
// inside the head function is the call site and is listed, and every other
// token the function lost is a difference.
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import type { MoveComparison, Side } from "./test-inventory-move.ts";
import {
  groupStatements,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export type BlockSpec = {
  /** The top-level function the block was taken from. */
  symbol: string;
  /** Source text the block's first statement starts with. */
  first: string;
  /** Source text the block's last statement starts with. */
  last: string;
};

export type Block = {
  spec: BlockSpec;
  /** The tokens of the block's statements in the base file. */
  tokens: Token[];
};

const SYNTAX =
  "--block takes <function>: <first statement> [.. <last statement>]";

/** `<function>: <first> .. <last>`; with no `..`, the block is one statement. */
export function parseBlockSpec(value: string): BlockSpec {
  const at = value.indexOf(":");
  const symbol = value.slice(0, at).trim();
  if (at < 0 || !/^[\w$]+$/.test(symbol)) throw new Error(SYNTAX);
  const ends = value
    .slice(at + 1)
    .split(/\s+\.\.\s+/)
    .map((end) => end.trim());
  const [first, last = first] = ends;
  if (ends.length > 2 || !first || !last) throw new Error(SYNTAX);
  return { symbol, first, last };
}

export function selectBlocks(
  parsed: ParsedSource,
  pair: { base: string; symbols: string[]; blocks: BlockSpec[] }
): Block[] {
  return pair.blocks.map((spec) => {
    if (pair.symbols.includes(spec.symbol)) {
      throw new Error(
        `block in ${spec.symbol}: the whole function is also selected by --symbol`
      );
    }
    const inner = bodyStatements(parsed, spec.symbol, pair.base);
    const first = matching(inner, spec.first, "start", spec.symbol, pair.base);
    const rest = inner.slice(first);
    const last =
      spec.last === spec.first
        ? 0
        : matching(rest, spec.last, "end", spec.symbol, pair.base);
    return { spec, tokens: rest.slice(0, last + 1).flatMap((s) => s.tokens) };
  });
}

/** The statements directly inside the body of a top-level function. */
function bodyStatements(
  parsed: ParsedSource,
  name: string,
  path: string
): Statement[] {
  const declaration = parsed.statements.find(
    (s) =>
      s.symbols.includes(name) &&
      s.code.findIndex((t) => t.text === "function") >= 0 &&
      s.code.findIndex((t) => t.text === "function") <
        s.code.findIndex((t) => t.text === "(")
  );
  if (!declaration) {
    throw new Error(
      `block function ${name} is not declared at top level in ${path}`
    );
  }
  const { code } = declaration;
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
  if (!open || close?.text !== "}") {
    throw new Error(`block function ${name} has no body in ${path}`);
  }
  const inside = declaration.tokens.slice(
    declaration.tokens.indexOf(open) + 1,
    declaration.tokens.indexOf(close)
  );
  return groupStatements(inside, parsed.text).statements;
}

function matching(
  statements: Statement[],
  anchor: string,
  end: "start" | "end",
  symbol: string,
  path: string
): number {
  const keys = lex(anchor, "block")
    .filter((token) => token.kind !== "comment")
    .map((token) => token.key);
  const found = statements.flatMap((statement, index) =>
    keys.length > 0 && keys.every((key, i) => statement.code[i]?.key === key)
      ? [index]
      : []
  );
  const where =
    end === "start"
      ? `in the body of ${symbol} in ${path}`
      : `after the block start in ${symbol}`;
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

/**
 * The head file that holds a block also holds the code around it that turns it
 * into a function: the signature before it and what it returns after it. Added
 * code with no block token before it or none after it is that wrapper, tolerated
 * and listed; added code between block tokens is a difference.
 */
export function tolerateWrapper(
  result: MoveComparison,
  head: Side
): MoveComparison {
  const added = new Set(result.findings.flatMap((finding) => finding.added));
  const isAdded = head.tokens.map((token) => added.has(token));
  if (isAdded.every(Boolean)) return result;
  const keys = head.tokens.map((token) => token.key);
  const at = new Map(head.tokens.map((token, i) => [token, i]));
  return {
    ...result,
    findings: result.findings.map((finding) => {
      const [from, to] = [finding.added[0], finding.added.at(-1)].map((token) =>
        at.get(token as Token)
      );
      if (finding.label !== "added" || !finding.fails) return finding;
      if (from === undefined || to === undefined) return finding;
      const edge = atEdge(keys, isAdded, from, to + 1);
      return edge
        ? {
            ...finding,
            fails: false,
            label: "added extraction code",
            added: head.tokens.slice(...edge),
          }
        : finding;
    }),
  };
}

// The added run [from, to) slid, past tokens it equals, to where no block token
// lies after it or none before it; undefined when it sits between block tokens.
// The aligner may put a run anywhere along such a slide, so a run in the middle
// of a tie is not a difference, and the slid run is the one to list.
function atEdge(
  keys: string[],
  isAdded: boolean[],
  from: number,
  to: number
): [number, number] | undefined {
  const right = [...isAdded];
  let [i, j] = [from, to];
  while (j < keys.length && !right[j] && keys[i] === keys[j]) {
    right[i] = false;
    right[j] = true;
    [i, j] = [i + 1, j + 1];
  }
  if (right.slice(j).every(Boolean)) return [i, j];
  const left = [...isAdded];
  [i, j] = [from, to];
  while (i > 0 && !left[i - 1] && keys[i - 1] === keys[j - 1]) {
    left[i - 1] = true;
    left[j - 1] = false;
    [i, j] = [i - 1, j - 1];
  }
  return left.slice(0, i).every(Boolean) ? [i, j] : undefined;
}

/**
 * Settles the remainder of a base file whose blocks moved. Code added inside the
 * head function that held a block is its call site, tolerated and listed; a
 * block whose function gained none was dropped, not moved.
 */
export function settleRemainder(
  result: MoveComparison,
  blocks: Block[],
  head: ParsedSource[]
): MoveComparison {
  const functions = new Map(
    blocks.map(({ spec }) => [
      spec.symbol,
      new Set(
        head
          .flatMap((parsed) => parsed.statements)
          .filter((s) => s.symbols.includes(spec.symbol))
          .flatMap((s) => s.tokens)
      ),
    ])
  );
  const called = new Set<string>();
  const findings = result.findings.map((finding): Finding => {
    const inside = [...functions].filter(([, tokens]) =>
      finding.added.every((token) => tokens.has(token))
    );
    if (!finding.fails || finding.label !== "added" || inside.length === 0) {
      return finding;
    }
    for (const [name] of inside) called.add(name);
    return { ...finding, fails: false, label: "added call site" };
  });
  const missing: Finding[] = blocks
    .filter(({ spec }) => !called.has(spec.symbol))
    .map(({ spec, tokens }) => ({
      label: "block without call site",
      fails: true,
      detail: spec.symbol,
      removed: tokens.slice(0, 1),
      added: [],
    }));
  return { ...result, findings: [...findings, ...missing] };
}
