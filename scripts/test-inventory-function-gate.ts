// Under `--strip-types` the differences of a pair are advisory, but a moved
// top-level `--symbol` function is a gate (#627), as a moved method is
// (test-inventory-method-gate.ts): a failing difference whose tokens lie inside
// the function at base or inside the head statement that declares it fails,
// with or without the flag. A function is a `function`, `async function` or
// generator declaration, or a `const` with one name bound to an arrow or a
// function expression. A constant, a class, a `const` bound to anything else
// and a whole-file pair stay advisory.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import {
  failingInside,
  spanOf,
  type Span,
} from "./test-inventory-method-gate.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);
const MODIFIERS = new Set(["export", "default", "async"]);

/** The index of the token that closes the group opened at `open`, or -1. */
function closing(code: Token[], open: number): number {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    const token = code[index]!;
    if (token.kind === "template") {
      if (token.text.startsWith("}")) depth -= 1;
      if (token.text.endsWith("${")) depth += 1;
    } else if (token.kind === "punct" && OPENERS.has(token.text)) depth += 1;
    else if (token.kind === "punct" && CLOSERS.has(token.text)) depth -= 1;
    if (depth === 0) return index;
  }
  return -1;
}

/** Whether `code[at]` starts a function expression that ends the statement. */
function functionExpression(code: Token[], at: number): boolean {
  let index = at + 1;
  if (code[index]?.text === "*") index += 1;
  if (code[index]?.kind === "word") index += 1;
  if (code[index]?.text !== "(") return false;
  const body = closing(code, index) + 1;
  if (code[body]?.text !== "{") return false;
  const end = closing(code, body);
  return end > 0 && [";", undefined].includes(code[end + 1]?.text);
}

/** Whether `code[at]` starts an arrow function: `x =>` or `(...) =>`. */
function arrow(code: Token[], at: number): boolean {
  const start = code[at];
  if (start?.kind === "word") return code[at + 1]?.text === "=>";
  if (start?.text !== "(") return false;
  return code[closing(code, at) + 1]?.text === "=>";
}

/**
 * Whether a top-level statement is a function the gate covers. A `const` arrow
 * ends the statement by the grammar (one name, so no `,` follows its body).
 */
export function isFunction(statement: Statement): boolean {
  const { code } = statement;
  let at = 0;
  while (code[at] && MODIFIERS.has(code[at]!.text)) at += 1;
  if (code[at]?.text === "function") return true;
  if (code[at]?.text !== "const" || statement.symbols.length !== 1) {
    return false;
  }
  if (code[at + 1]?.kind !== "word" || code[at + 2]?.text !== "=") return false;
  let value = at + 3;
  if (code[value]?.text === "async" && code[value + 1]?.text !== "=>") {
    value += 1;
  }
  return code[value]?.text === "function"
    ? functionExpression(code, value)
    : arrow(code, value);
}

/** The spans of the moved functions at base, and of their declarations at head. */
function movedSpans(statements: Statement[], head?: ParsedSource): Span[] {
  return statements.filter(isFunction).flatMap((statement) => {
    const declarations =
      head?.statements.filter((candidate) =>
        candidate.symbols.some((name) => statement.symbols.includes(name)),
      ) ?? [];
    return [statement, ...declarations].flatMap((s) => {
      const span = spanOf(s.code);
      return span ? [span] : [];
    });
  });
}

/**
 * The failing findings of a pair that touch a moved top-level function or its
 * head declaration: these stay failures under `--strip-types`.
 */
export function functionGates(
  result: MoveComparison,
  statements: Statement[],
  head?: ParsedSource,
): Finding[] {
  return failingInside(result, movedSpans(statements, head));
}
