// A statement list nested in a function body: the body of the function's one
// `try` (`--block "runTask > try: <first> .. <last>"`), or of that `try`
// statement's `finally` clause (`runTask > finally: ...`), or a clause of the one
// `try` inside that `try`'s body (`runTask > try > try`, `> try > catch`,
// `> try > finally`). The source function is compared with its frame, the
// tokens of the `try` statement outside the selected lists (`try {`, the
// closing braces, the clauses not selected), so only the lists are open to the
// block.
import type { Block } from "./test-inventory-block.ts";
import type { Token } from "./test-inventory-lexer.ts";
import { groupStatements, type Statement } from "./test-inventory-source.ts";

export const isTry = (statement: Statement): boolean =>
  statement.code[0]?.text === "try";

/** The clause of a `try` statement a nested block is selected from. */
export type Clause = "try" | "catch" | "finally";

/**
 * The statement list a nested block is selected from: the `try` or `finally`
 * clause of the function's one `try` (and its `catch` clause, for a method), or a clause of the one `try` directly
 * inside that `try`'s body (`try > try`, `try > catch`, `try > finally`).
 */
export type Within = "try" | "catch" | "finally" | `try > ${Clause}`;

const WITHINS: readonly string[] = [
  "try",
  "finally",
  "try > try",
  "try > catch",
  "try > finally",
];

export const isWithin = (name: string): name is Within =>
  WITHINS.includes(name);

/**
 * The paths a class method takes: those of a top-level function, and the
 * `catch` clause of the method's one `try` (`Class.method > catch`). A top-level
 * function keeps its paths: `function > catch` is still not one.
 */
export const isMethodWithin = (name: string): name is Within =>
  isWithin(name) || name === "catch";

const INDEXED = /^try\[(\d+)\]$/;

/**
 * The statement list a path names (the parts between `>`, after the function)
 * and, for `try[N]`, the 1-based `try` statement it picks from a body with
 * several; undefined when the path is not a statement list. `try[N]`,
 * `try[N] > catch` and `try[N] > finally` are the paths of the Nth `try`: its
 * body and its two clauses.
 */
export function parsePath(
  path: string[],
  method: boolean,
): { within: Within; index?: number } | undefined {
  const [first = "", ...rest] = path;
  const picked = INDEXED.exec(first);
  if (picked) {
    const index = Number(picked[1]);
    const clause = rest.join(" > ");
    return index >= 1 && ["", "catch", "finally"].includes(clause)
      ? { within: clause === "" ? "try" : (clause as Within), index }
      : undefined;
  }
  const within = path.join(" > ");
  return (method ? isMethodWithin : isWithin)(within) ? { within } : undefined;
}

/** The clause of the nearest `try` statement a path ends in. */
export const clauseOf = (within: Within): Clause =>
  within.slice(within.lastIndexOf(" ") + 1) as Clause;

/** Whether the path goes through the function's `try` into one inside it. */
export const isDeep = (within: Within): boolean => within.startsWith("try >");

/**
 * The one `try` statement of a statement list, or the `pick`th (1-based) when
 * the path says which; anything else is an error. A list with several names
 * the lines of its `try` statements when `pick` could choose among them.
 */
export function onlyTry(
  inner: Statement[],
  scope: string,
  path: string,
  clause: Clause = "try",
  pick?: { index?: number; suggest: boolean },
): Statement {
  const found = inner.filter(isTry);
  const where = `block path \`${path}\`: ${scope}`;
  const [only] = found;
  if (!only) throw new Error(`${where} has no try statement`);
  const index = pick?.index;
  if (index === undefined && found.length > 1) {
    const lines = found.map((statement) => statement.code[0]?.line).join(", ");
    throw new Error(
      `${where} has ${found.length} try statements; a nested --block needs a body with one${
        pick?.suggest
          ? ` (try statements at lines ${lines}; select one with \`try[N]\`, N from 1 to ${found.length})`
          : ""
      }`,
    );
  }
  const chosen = index === undefined ? only : found[index - 1];
  if (!chosen) {
    const lines = found.map((statement) => statement.code[0]?.line).join(", ");
    throw new Error(
      `${where} has ${found.length} try statement${found.length === 1 ? "" : "s"} (line${found.length === 1 ? "" : "s"} ${lines}); try[${index}] selects none of them`,
    );
  }
  if (clause !== "try" && clauseOpen(chosen.code, clause) < 0) {
    throw new Error(`${where} has no ${clause} clause`);
  }
  return chosen;
}

/** A nested block's `try` statement, the one around it for a deep path, and its list. */
export type Located = {
  container: Statement;
  outer?: Statement;
  list: Statement[];
  /** Position (0-based) of the function's `try` among the `try` statements of its body. */
  at: number;
};

/** Finds the statement list a nested path names in a function's body; `index` is the 1-based `try[N]`. */
export function locate(
  inner: Statement[],
  text: string,
  symbol: string,
  file: string,
  within: Within,
  index?: number,
): Located {
  const path = `${symbol} > ${spelling(within, index)}`;
  const clause = clauseOf(within);
  const body = `the body of ${symbol} in ${file}`;
  const tries = inner.filter(isTry);
  if (!isDeep(within)) {
    const container = onlyTry(inner, body, path, clause, {
      index,
      suggest: true,
    });
    return {
      container,
      list: clauseList(container, text, clause),
      at: tries.indexOf(container),
    };
  }
  const outer = onlyTry(inner, body, path);
  const container = onlyTry(
    clauseList(outer, text, "try"),
    `the try block of ${symbol} in ${file}`,
    path,
    clause,
  );
  return {
    container,
    outer,
    list: clauseList(container, text, clause),
    at: tries.indexOf(outer),
  };
}

/** A path as written: `try[N]` selects the Nth `try` of a body that has several. */
export function spelling(within: Within, index?: number): string {
  if (index === undefined) return within;
  return within === "try" ? `try[${index}]` : `try[${index}] > ${within}`;
}

/**
 * The index in `code` of the `{` that opens a clause of a `try` statement, or
 * -1 when the statement has none. The clauses are read in order (`try { }`,
 * `catch (e) { }`, `finally { }`) so a `finally` inside one of the bodies is
 * never taken for the statement's own.
 */
export function clauseOpen(code: Token[], clause: Clause): number {
  if (code[0]?.text !== "try" || code[1]?.text !== "{") return -1;
  if (clause === "try") return 1;
  let at = closing(code, 1) + 1;
  if (at <= 0) return -1;
  let catchOpen = -1;
  if (code[at]?.text === "catch") {
    at += 1;
    if (code[at]?.text === "(") at = closing(code, at) + 1;
    if (code[at]?.text !== "{") return -1;
    catchOpen = at;
    at = closing(code, at) + 1;
  }
  if (clause === "catch") return catchOpen;
  return code[at]?.text === "finally" && code[at + 1]?.text === "{"
    ? at + 1
    : -1;
}

/** The statements directly inside the braces of a clause of a `try` statement. */
export function clauseList(
  statement: Statement,
  text: string,
  clause: Clause = "try",
): Statement[] {
  const at = clauseOpen(statement.code, clause);
  const close = at < 0 ? -1 : closing(statement.code, at);
  if (close < 0) return [];
  const from = statement.tokens.indexOf(statement.code[at] as Token);
  const to = statement.tokens.indexOf(statement.code[close] as Token);
  return groupStatements(statement.tokens.slice(from + 1, to), text).statements;
}

/** The statements directly inside the braces of a `try` statement's body. */
export const tryList = (statement: Statement, text: string): Statement[] =>
  clauseList(statement, text, "try");

/** A `try` statement without the statements of its lists. */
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
