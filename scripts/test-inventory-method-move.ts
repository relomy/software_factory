// A class method moved into a top-level function of the head file (the method
// to function extraction of the sandcastle runner): the head function adds one
// leading parameter, `this` reads become that parameter (`--rename this=runner`),
// and the class keeps the method as a wrapper whose body is exactly one
// statement, `return fn(this, ...)` or `return await fn(this, ...)`.
//
// The base side of the pair is the method written as a function; the remainder
// of the base file holds the method with its body replaced by the wrapper the
// head must have. Both are token sequences compared by the ordinary move proof,
// so any other change to the method is a difference.
import { settle, type Settled } from "./test-inventory-block-align.ts";
import {
  appliedRenames,
  compileRules,
  substitute,
} from "./test-inventory-block-rename.ts";
import type { Substitution } from "./test-inventory-block.ts";
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import { forwarded } from "./test-inventory-method-forward.ts";
import { methodsOf, type Method } from "./test-inventory-method.ts";
import type { MoveComparison, Side } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";

const DEFAULT_LEAD = "runner";

/** Tokens for `text`, standing where `place` stands in the source. */
function written(text: string, place: Token): Token[] {
  const { file, start, end, line, endLine } = place;
  const stand = (token: Token): Token => ({
    ...token,
    file,
    start,
    end,
    line,
    endLine,
  });
  return lex(text, "method")
    .filter((token) => token.kind !== "comment")
    .map(stand);
}

const isThis = (tokens: Token[], at: number) =>
  tokens[at]?.text === "this" &&
  tokens[at]?.kind === "word" &&
  tokens[at - 1]?.text !== ".";

/** The method written as a function of one more leading parameter. */
function functionForm(method: Method, lead: string): Token[] {
  const tokens = [...method.tokens];
  if (method.params.length > 0) {
    tokens.splice(
      tokens.indexOf(method.open) + 1,
      0,
      ...written(`${lead} ,`, method.open)
    );
  } else {
    tokens.splice(
      tokens.indexOf(method.open) + 1,
      0,
      ...written(lead, method.open)
    );
  }
  const before = method.star ?? method.nameToken;
  tokens.splice(tokens.indexOf(before), 0, ...written("function", before));
  return tokens;
}

function guard(method: Method, label: string, detail: string): Finding {
  return {
    label,
    fails: true,
    detail: `${method.qualified}: ${detail}`,
    removed: [method.nameToken],
    added: [],
  };
}

/** A pair's base side with its methods written as functions, and what that says. */
export type MovedMethods = {
  side: Side;
  /** The result with the applied renames and the `this` guards listed. */
  merge(result: MoveComparison): MoveComparison;
  /** The guards fail even when `--strip-types` makes differences advisory. */
  gate(gated?: ReadonlySet<Finding>): Set<Finding>;
};

export function movedMethods(
  side: Side,
  methods: Method[],
  renames: Substitution[]
): MovedMethods {
  if (methods.length === 0) {
    return { side, merge: (result) => result, gate: (gated) => new Set(gated) };
  }
  const named = renames.find((rename) => rename.from === "this")?.to;
  const lead = named ?? DEFAULT_LEAD;
  if (!/^[\w$]+$/.test(lead)) {
    throw new Error(
      `--rename this=${lead}: the leading parameter is a plain name`
    );
  }
  const rules = compileRules(
    renames,
    methods.map((method) => ({ statements: [{ tokens: method.tokens }] }))
  );
  const tokens: Token[] = [];
  const guards: Finding[] = [];
  for (const method of methods) {
    const moved = substitute({ tokens: functionForm(method, lead) }, rules);
    tokens.push(...moved);
    const nested = method.tokens.some(
      (token, i) =>
        ["function", "class"].includes(token.text) &&
        token.kind === "word" &&
        method.tokens[i - 1]?.text !== "."
    );
    const uses = method.tokens.some((_, i) => isThis(method.tokens, i));
    if (moved.some((_, i) => isThis(moved, i))) {
      guards.push(
        guard(
          method,
          "this left in a moved method",
          "a function has no `this`; declare --rename this=<leading parameter>"
        )
      );
    } else if (uses && nested) {
      guards.push(
        guard(
          method,
          "this in a nested function or class",
          "the rename reads `this` of an inner function as the outer one; review and move by hand"
        )
      );
    }
  }
  const findings = [...appliedRenames(rules), ...guards];
  return {
    side: {
      ...side,
      tokens: [...side.tokens, ...tokens].sort((a, b) => a.start - b.start),
    },
    merge: (result) => ({
      ...result,
      findings: [...result.findings, ...findings],
    }),
    gate: (gated) => new Set([...(gated ?? []), ...guards]),
  };
}

/** What the class keeps of the methods: the base remainder, and the wrappers found at head. */
export type KeptMethods = {
  side: Side;
  /** Each head wrapper that is exactly what the base method asks for. */
  findings: Finding[];
  /** With methods, every difference fails, with or without `--strip-types`. */
  settle(compared: MoveComparison): Settled | undefined;
};

const isTrailingComma = (tokens: Token[], at: number) =>
  tokens[at]?.text === "," && [")", "}"].includes(tokens[at + 1]?.text ?? "");

/**
 * The expected wrapper with a trailing comma wherever the head's has one before
 * a closing `)` or `}` (prettier adds one to a call it breaks across lines).
 * Only that comma is tolerated: any other difference stays a difference.
 */
function withTrailingCommas(expected: Token[], found: Token[]): Token[] {
  const comma = expected.find((token) => token.text === ",");
  if (!comma) return expected;
  const rest = [...expected];
  const tokens = found.flatMap((_, at) => {
    const next = isTrailingComma(found, at) ? { ...comma } : rest.shift();
    return next ? [next] : [];
  });
  return [...tokens, ...rest];
}

// The tokens without the bodies in `gone`; a wrapper follows its method's `{`.
function replaced(
  tokens: Token[],
  gone: Set<Token>,
  wrappers: Map<Token, Token[]>
): Token[] {
  const kept: Token[] = [];
  for (const token of tokens) {
    if (gone.has(token)) continue;
    kept.push(token, ...(wrappers.get(token) ?? []));
  }
  return kept;
}

export function keptMethods(
  side: Side,
  methods: Method[],
  head: ParsedSource | undefined
): KeptMethods {
  if (methods.length === 0) {
    return { side, findings: [], settle: () => undefined };
  }
  const atHead = head ? methodsOf(head) : [];
  const gone = new Set(methods.flatMap((method) => method.body));
  const wrappers = new Map<Token, Token[]>();
  const findings: Finding[] = [];
  for (const method of methods) {
    const mine = atHead.find((m) => m.qualified === method.qualified);
    const [first, second] =
      mine?.body.filter((t) => t.kind !== "comment") ?? [];
    const awaited = first?.text === "return" && second?.text === "await";
    const args = ["this", ...forwarded(method)].join(" , ");
    const call = `return ${awaited ? "await " : ""}${method.name} ( ${args} ) ;`;
    const keys = (list: Token[]) =>
      list.map((token) => token.key).join("\u0001");
    const exact = written(call, method.bodyOpen);
    const commas = withTrailingCommas(exact, mine?.body ?? []);
    const expected = mine && keys(mine.body) === keys(commas) ? commas : exact;
    wrappers.set(method.bodyOpen, expected);
    if (mine && keys(mine.body) === keys(expected)) {
      findings.push({
        label: "tolerated wrapper",
        fails: false,
        detail: method.qualified,
        removed: [],
        added: mine.body,
      });
    }
  }
  return {
    side: { ...side, tokens: replaced(side.tokens, gone, wrappers) },
    findings,
    settle: (compared) => settle(compared, { findings: [], inside: new Set() }),
  };
}
