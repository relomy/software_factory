// A class method moved into a top-level function of the head file (the method
// to function extraction of the sandcastle runner): the head function adds one
// leading parameter, `this` reads become that parameter (`--rename this=runner`),
// and the class keeps the method as a wrapper whose body is exactly one
// statement, `return fn(this, ...)` or `return await fn(this, ...)`.
//
// A constructor moves the same way, with the head function named by the author
// (`--symbol <Class>.constructor=<function>`): the head function takes the
// constructor's parameter pattern after the leading parameter, token for token,
// and the class keeps `constructor(<name>) { fn(this, <name>); }` (a statement,
// not a `return`). `super` in the moved body fails: a function has no `super`.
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
import type { Rewriter } from "./test-inventory-drop-ledger.ts";
import {
  assignmentGuards,
  superGuards,
} from "./test-inventory-method-assign.ts";
import { forwarded } from "./test-inventory-method-forward.ts";
import { bodyGates } from "./test-inventory-method-gate.ts";
import {
  constructorsOf,
  methodsOf,
  type Method,
} from "./test-inventory-method.ts";
import type { MoveComparison, Side } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";
import { thisGuards } from "./test-inventory-this.ts";

const DEFAULT_LEAD = "runner";

/** Tokens for `text`, standing where `place` stands in the source. */
export function written(text: string, place: Token): Token[] {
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

const isConstructor = (method: Method): boolean =>
  method.name === "constructor";

/** The method written as a function of one more leading parameter. */
function functionForm(
  method: Method,
  lead: string,
  source: Token[] = method.tokens,
): Token[] {
  const tokens = [...source];
  if (method.params.length > 0) {
    tokens.splice(
      tokens.indexOf(method.open) + 1,
      0,
      ...written(`${lead} ,`, method.open),
    );
  } else {
    tokens.splice(
      tokens.indexOf(method.open) + 1,
      0,
      ...written(lead, method.open),
    );
  }
  const before = method.star ?? method.nameToken;
  // A constructor has no name: the head function's takes its place.
  const named = isConstructor(method) ? `function ${method.head}` : "function";
  tokens.splice(
    tokens.indexOf(before),
    isConstructor(method) ? 1 : 0,
    ...written(named, before),
  );
  return tokens;
}

/** A pair's base side with its methods written as functions, and what that says. */
export type MovedMethods = {
  side: Side;
  /** The result with the applied renames and the `this` guards listed. */
  merge(result: MoveComparison): MoveComparison;
  /**
   * The guards, and the differences of `result` inside a moved method or its
   * head function, fail even when `--strip-types` makes differences advisory.
   */
  gate(result: MoveComparison, gated?: ReadonlySet<Finding>): Set<Finding>;
};

export function movedMethods(
  side: Side,
  methods: Method[],
  renames: Substitution[],
  drops?: Rewriter,
  head?: ParsedSource,
): MovedMethods {
  if (methods.length === 0) {
    return {
      side,
      merge: (result) => result,
      gate: (_result, gated) => new Set(gated),
    };
  }
  const named = renames.find((rename) => rename.from === "this")?.to;
  const lead = named ?? DEFAULT_LEAD;
  if (!/^[\w$]+$/.test(lead)) {
    throw new Error(
      `--rename this=${lead}: the leading parameter is a plain name`,
    );
  }
  const rules = compileRules(
    renames,
    methods.map((method) => ({ statements: [{ tokens: method.tokens }] })),
  );
  const tokens: Token[] = [];
  const guards: Finding[] = [];
  for (const method of methods) {
    const read = drops?.rewrite(method.tokens, method.className);
    const moved = substitute(
      { tokens: functionForm(method, lead, read) },
      rules,
    );
    tokens.push(...moved);
    guards.push(
      ...thisGuards(
        method.qualified,
        "method",
        method.nameToken,
        method.tokens,
        moved,
      ),
      ...superGuards(method, moved),
      ...(isConstructor(method) ? assignmentGuards(method, head) : []),
    );
  }
  const findings = [
    ...appliedRenames(rules),
    ...(drops?.findings() ?? []),
    ...guards,
  ];
  return {
    side: {
      ...side,
      tokens: [...side.tokens, ...tokens].sort((a, b) => a.start - b.start),
    },
    merge: (result) => ({
      ...result,
      findings: [...result.findings, ...findings],
    }),
    gate: (result, gated) =>
      new Set([
        ...(gated ?? []),
        ...guards,
        ...bodyGates(result, methods, head),
      ]),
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

// The tokens without the bodies in `gone`; a wrapper follows its method's `{`.
function replaced(
  tokens: Token[],
  gone: Set<Token>,
  wrappers: Map<Token, Token[]>,
): Token[] {
  const kept: Token[] = [];
  for (const token of tokens) {
    if (gone.has(token)) continue;
    kept.push(token, ...(wrappers.get(token) ?? []));
  }
  return kept;
}

/**
 * The one statement a wrapper's body must be: `return fn(this, ...)`,
 * optionally awaited; a constructor's is `fn(this, <id>);`, the head function
 * called as a statement with the one name the class gives its parameter.
 */
export function wrapperBody(
  method: Method,
  awaited: boolean,
  id = "options",
): Token[] {
  const ctor = isConstructor(method);
  const args = ["this", ...(ctor ? [id] : forwarded(method))].join(" , ");
  const call = ctor
    ? `${method.head} ( ${args} ) ;`
    : `return ${awaited ? "await " : ""}${method.name} ( ${args} ) ;`;
  return written(call, method.bodyOpen);
}

export const sameTokens = (a: Token[], b: Token[]): boolean =>
  a.map((token) => token.key).join("\u0001") ===
  b.map((token) => token.key).join("\u0001");

export function keptMethods(
  side: Side,
  methods: Method[],
  head: ParsedSource | undefined,
): KeptMethods {
  if (methods.length === 0) {
    return { side, findings: [], settle: () => undefined };
  }
  const atHead = head ? [...methodsOf(head), ...constructorsOf(head)] : [];
  const gone = new Set<Token>();
  const wrappers = new Map<Token, Token[]>();
  const findings: Finding[] = [];
  for (const method of methods) {
    const mine = atHead.find((m) => m.qualified === method.qualified);
    const [first, second] =
      mine?.body.filter((t) => t.kind !== "comment") ?? [];
    const ctor = isConstructor(method);
    const awaited = first?.text === "return" && second?.text === "await";
    // A constructor takes the one name the head wrapper gives it, and drops the
    // pattern it destructured; the head function holds the pattern.
    const name = ctor && mine?.params.length === 1 ? mine.params[0] : undefined;
    const id = name?.kind === "word" ? name.text : "options";
    const expected = wrapperBody(method, awaited, id);
    method.body.forEach((token) => gone.add(token));
    wrappers.set(method.bodyOpen, expected);
    if (ctor) {
      const from = method.tokens.indexOf(method.open);
      const to = method.tokens.indexOf(method.close);
      method.tokens.slice(from + 1, to).forEach((token) => gone.add(token));
      wrappers.set(method.open, written(id, method.open));
    }
    if (mine && sameTokens(mine.body, expected)) {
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
    side: {
      ...side,
      tokens: replaced(side.tokens, gone, wrappers),
      // The wrapper calls the head function, which the import brings in.
      declared: [...(side.declared ?? []), ...methods.map((m) => m.head)],
    },
    findings,
    settle: (compared) => settle(compared, { findings: [], inside: new Set() }),
  };
}
