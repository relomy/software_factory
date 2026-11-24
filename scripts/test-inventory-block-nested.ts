// A statement list nested in a function body: the body of the function's one
// `try` (`--block "runTask > try: <first> .. <last>"`). The source function is
// compared with its frame, the tokens of the `try` statement outside that list
// (`try {`, the closing brace, the `catch` and `finally` clauses), so only the
// list is open to the block.
import type { Block } from "./test-inventory-block.ts";
import type { Token } from "./test-inventory-lexer.ts";
import { groupStatements, type Statement } from "./test-inventory-source.ts";

export const isTry = (statement: Statement): boolean =>
  statement.code[0]?.text === "try";

/** The one `try` statement of a function body; anything else is an error. */
export function onlyTry(
  inner: Statement[],
  symbol: string,
  path: string
): Statement {
  const found = inner.filter(isTry);
  const where = `block path \`${symbol} > try\`: the body of ${symbol} in ${path}`;
  const [only] = found;
  if (!only) throw new Error(`${where} has no try statement`);
  if (found.length > 1) {
    throw new Error(
      `${where} has ${found.length} try statements; a nested --block needs a body with one`
    );
  }
  return only;
}

/** The statements directly inside the braces of a `try` statement. */
export function tryList(statement: Statement, text: string): Statement[] {
  const open = statement.tokens.findIndex(
    (token) => token === statement.code[1]
  );
  if (open < 0) return [];
  let depth = 0;
  for (let at = open; at < statement.tokens.length; at += 1) {
    const token = statement.tokens[at];
    if (token?.kind !== "punct") continue;
    if (token.text === "{") depth += 1;
    else if (token.text === "}") depth -= 1;
    if (depth === 0) {
      const inside = statement.tokens.slice(open + 1, at);
      return groupStatements(inside, text).statements;
    }
  }
  return [];
}

/** A `try` statement without the statements of its list. */
export function frameOf(statement: Statement, list: Statement[]): Token[] {
  const inside = new Set(list.flatMap((s) => s.tokens));
  return statement.tokens.filter((token) => !inside.has(token));
}

/**
 * A block moved out of a nested list must be replaced by a call that returns,
 * and awaits, exactly where the block's last statement did: a `return await`
 * kept inside the `try` is what lets the `catch` and `finally` see the result,
 * and a `return` the block never had would skip the statements after it. One
 * exception: a block that ends in a `try` and `catch` whose every path returns
 * or throws has no statement after it that could run, so its call may be
 * `return await <call>`.
 */
export function keepsReturn(block: Block, call: Statement): boolean {
  if (!block.container) return true;
  const lastStatement = block.statements.at(-1);
  const last = lastStatement?.code ?? [];
  const returns = (code: Token[]) => code[0]?.text === "return";
  const awaits = (code: Token[]) => returns(code) && code[1]?.text === "await";
  if (returns(last) === returns(call.code)) {
    return awaits(last) === awaits(call.code);
  }
  return (
    awaits(call.code) && lastStatement !== undefined && ends(lastStatement.code)
  );
}

const OPEN = new Set(["{", "(", "["]);
const CLOSE = new Set(["}", ")", "]"]);

/** The index of the token that closes the bracket at `open`, or -1. */
function closing(code: Token[], open: number): number {
  let depth = 0;
  for (let at = open; at < code.length; at += 1) {
    const token = code[at] as Token;
    if (token.kind === "template") {
      if (token.text.startsWith("}")) depth -= 1;
      if (token.text.endsWith("${")) depth += 1;
    } else if (token.kind === "punct") {
      if (OPEN.has(token.text)) depth += 1;
      else if (CLOSE.has(token.text)) depth -= 1;
    }
    if (depth === 0) return at;
  }
  return -1;
}

/**
 * Whether every path through a `try` { } `catch (e) { }` statement returns or
 * throws. Only what it can show counts: each of the two bodies must end in a
 * `return`, a `throw` or a `while (true)` loop with no `break` in it. A
 * `finally`, an `if` at the end, a nested `try` or any other last statement
 * could fall through, so none of them ends the statement.
 */
function ends(code: Token[]): boolean {
  if (code[0]?.text !== "try" || code[1]?.text !== "{") return false;
  const tryEnd = closing(code, 1);
  if (tryEnd < 0 || code[tryEnd + 1]?.text !== "catch") return false;
  let open = tryEnd + 2;
  if (code[open]?.text === "(") open = closing(code, open) + 1;
  if (open <= 0 || code[open]?.text !== "{") return false;
  const catchEnd = closing(code, open);
  const clean = code.at(-1)?.text === ";" ? code.length - 1 : code.length;
  if (catchEnd < 0 || catchEnd + 1 !== clean) return false;
  return (
    terminal(code.slice(2, tryEnd)) && terminal(code.slice(open + 1, catchEnd))
  );
}

/** Whether a body ends in a `return`, a `throw` or a loop that cannot exit. */
function terminal(body: Token[]): boolean {
  const last = groupStatements(body, "").statements.at(-1)?.code ?? [];
  const [first, second, third, fourth] = last;
  if (first?.text === "return" || first?.text === "throw") return true;
  const forever =
    first?.text === "while" &&
    second?.text === "(" &&
    third?.text === "true" &&
    fourth?.text === ")";
  return forever && !last.some((token) => token.text === "break");
}
