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
 * and a `return` the block never had would skip the statements after it.
 */
export function keepsReturn(block: Block, call: Statement): boolean {
  if (!block.container) return true;
  const last = block.statements.at(-1)?.code ?? [];
  const returns = (code: Token[]) => code[0]?.text === "return";
  const awaits = (code: Token[]) => returns(code) && code[1]?.text === "await";
  return (
    returns(last) === returns(call.code) && awaits(last) === awaits(call.code)
  );
}
