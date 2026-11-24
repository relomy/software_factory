// The substitutions an author declares for a block (`--rename <from>=<to>`): the
// block reads `to` where the source function read `from`. A rename may not be a
// way to hide a change, so it is narrow: `to` may not already occur in the
// block (as a name, not a property: it would alias two names), an undotted `from` is a binding or a
// reference and never a property name or an object key, a dotted `from` is a
// whole member-expression path, and every rename applied is listed with its
// count.
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import type { Block, Substitution } from "./test-inventory-block.ts";
import type { Statement } from "./test-inventory-source.ts";

export type Rules = {
  rules: { from: string[]; to: Token[] }[];
  substitutions: Substitution[];
  /** How many times each rule matched, over every block compared. */
  counts: number[];
};

const words = (text: string) =>
  lex(text, "rename").filter((token) => token.kind !== "comment");
const keysOf = (tokens: Token[]) => tokens.map((token) => token.key);

// The nearest token before (`step` -1) or after (+1) `at` that is code: a
// comment between a shorthand property and its neighbour does not change what
// the property is.
function neighbour(tokens: Token[], at: number, step: 1 | -1) {
  for (let i = at + step; tokens[i]; i += step) {
    if (tokens[i]?.kind !== "comment") return tokens[i];
  }
  return undefined;
}

type Inside = ("object" | "block" | "paren" | "bracket" | undefined)[];

// A `{` opens a block only after one of these, or at the start of a statement;
// after any other token (an operator, a comma, a colon, a keyword such as
// `return`) it opens an object literal or pattern. The rule is inverted from
// "an object only after these" so an operator nobody listed cannot turn an
// object into a block, which would read a renamed shorthand property as a name.
const BEFORE_BLOCK = new Set([
  ")",
  "else",
  "try",
  "catch",
  "finally",
  "do",
  "=>",
  ";",
  "}",
  "{",
]);

// The kind of bracket each token sits directly inside, to tell an object key
// or a shorthand property from a name.
function openers(tokens: Token[]): Inside {
  const stack: ("object" | "block" | "paren" | "bracket")[] = [];
  return tokens.map((token, i) => {
    const inside = stack.at(-1);
    if (token.kind === "punct") {
      if (token.text === "{") {
        const before = neighbour(tokens, i, -1)?.text;
        const block = before === undefined || BEFORE_BLOCK.has(before);
        stack.push(block ? "block" : "object");
      } else if (token.text === "(") stack.push("paren");
      else if (token.text === "[") stack.push("bracket");
      else if (["}", ")", "]"].includes(token.text)) stack.pop();
    }
    return inside;
  });
}

type Match = "name" | "shorthand" | undefined;

// Whether `from` starts at `at` as a name, as a shorthand property (`{ a }`,
// which reads and binds `a`), or not at all: after a `.` it is a property,
// before a `:` in an object it is a key, before a `(` in an object a method.
function matches(
  tokens: Token[],
  inside: Inside,
  at: number,
  from: string[]
): Match {
  if (!from.every((key, j) => tokens[at + j]?.key === key)) return undefined;
  const [before, after] = [
    neighbour(tokens, at, -1)?.text,
    neighbour(tokens, at + from.length - 1, 1)?.text,
  ];
  if (before === "." || before === "?.") return undefined;
  const member = inside[at] === "object" && (before === "{" || before === ",");
  if (from.length > 1 || !member) return "name";
  if (after === ":" || after === "(") return undefined;
  return [",", "}", "="].includes(after ?? "") ? "shorthand" : "name";
}

export function compileRules(
  substitutions: Substitution[],
  blocks: Block[]
): Rules {
  substitutions.forEach((a, i) =>
    substitutions.forEach((b, j) => {
      if (i < j && a.to === b.to) {
        throw new Error(
          `--rename ${a.from}=${a.to} and --rename ${b.from}=${b.to} share <to> ${a.to}`
        );
      }
      if (i !== j && a.to === b.from) {
        throw new Error(
          `--rename ${a.from}=${a.to}: ${a.to} is also the <from> of --rename ${b.from}=${b.to}`
        );
      }
    })
  );
  const rules = substitutions.map(({ from, to }) => {
    const target = words(to);
    const taken = blocks
      .flatMap((block) => block.statements)
      .some(({ tokens }) => {
        const inside = openers(tokens);
        return tokens.some((_, i) =>
          matches(tokens, inside, i, keysOf(target))
        );
      });
    if (taken) {
      throw new Error(
        `--rename ${from}=${to}: ${to} already occurs in the block`
      );
    }
    return { from: keysOf(words(from)), to: target };
  });
  return { rules, substitutions, counts: rules.map(() => 0) };
}

/** A statement's tokens after the substitutions, standing at the lines they replace. */
export function substitute(statement: Statement, rules: Rules): Token[] {
  const { tokens } = statement;
  const inside = openers(tokens);
  const result: Token[] = [];
  for (let i = 0; i < tokens.length;) {
    let mode: Match;
    const hit = rules.rules.findIndex((rule) => {
      mode = matches(tokens, inside, i, rule.from);
      return mode !== undefined;
    });
    const rule = rules.rules[hit];
    const at = tokens[i] as Token;
    if (!rule) {
      result.push(at);
      i += 1;
      continue;
    }
    rules.counts[hit] = (rules.counts[hit] ?? 0) + 1;
    const { file, start, end, line, endLine } = at;
    const place = (token: Token) => ({
      ...token,
      file,
      start,
      end,
      line,
      endLine,
    });
    // A shorthand property keeps its key: `{ a }` becomes `{ a: to }`.
    if (mode === "shorthand") {
      result.push(at, ...words(":").map(place));
    }
    result.push(...rule.to.map(place));
    i += rule.from.length;
  }
  return result;
}

/** Every rename applied, one advisory each so a verdict never hides it; a rename that matched nothing is an error. */
export function appliedRenames(rules: Rules): Finding[] {
  return rules.substitutions.map(({ from, to }, i) => {
    const count = rules.counts[i] ?? 0;
    if (count === 0) {
      throw new Error(`--rename ${from} matches nothing in the block`);
    }
    return {
      label: "applied rename",
      fails: false,
      advisory: true,
      detail: `${from} -> ${to} (${count} occurrence${count === 1 ? "" : "s"})`,
      removed: [],
      added: [],
    };
  });
}
