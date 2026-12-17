// Redundant grouping parentheses are formatting: `=> (c ? a : b)` and
// `=> c ? a : b` run the same, and so do `x = (await f()) as T` after a strip
// (`x = (await f()) ;`) and the untyped `x = await f();`. A `(`...`)` pair is
// taken out of the token stream, on both sides, only when it provably groups
// nothing:
//
// - it stands where a whole assignment-level expression stands: after `=`, an
//   assignment operator, `=>`, `return`, `throw`, `(`, `,` or `[`, and before
//   `;`, `,`, `)`, `]`, `}` or the end of the file. So no operator, call, member
//   access, `?.` chain or `as` can reach across it (`(a + b) * c`, `(a?.b).c`,
//   `(function () {})()`, `f(a)`, `if (a)` and `(a) => b` all keep theirs);
// - what it holds is not empty, has no comma at its own level (`(a, b)` is a
//   sequence; `f((a, b))` is one argument, `f(a, b)` is two), no `in` at its
//   own level (`for (var i = (a in b); ;)`) and does not start with `{` (`=> ({})`
//   is an object, `=> {}` a body);
// - neither parenthesis carries a line-break or regular-expression marker in
//   its key (`return` + line break + `(`), which the lexer set.
//
// The first token kept inside is copied with the dropped `(` as `openGroups`, so
// `groupFindings` lists a pair of equal tokens where only one side had the
// parentheses, as an advisory with its line; both sides having them is silent.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";

const BEFORE = new Set([
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "<<=",
  ">>=",
  ">>>=",
  "&=",
  "|=",
  "^=",
  "&&=",
  "||=",
  "??=",
  "=>",
  "(",
  ",",
  "[",
]);
const BEFORE_WORDS = new Set(["return", "throw"]);
const AFTER = new Set([";", ",", ")", "]", "}"]);
const MEMBER = new Set([".", "?."]);

const isPunct = (token: Token | undefined, text: string) =>
  token?.kind === "punct" && token.text === text;

function opensExpression(code: Token[], open: number): boolean {
  const before = code[open - 1];
  if (!before) return false;
  if (before.kind === "word") {
    // `a.return(x)` is a call, not a `return` statement.
    return (
      BEFORE_WORDS.has(before.text) &&
      !MEMBER.has(code[open - 2]?.text ?? "") &&
      before.key === before.text
    );
  }
  return before.kind === "punct" && BEFORE.has(before.text);
}

/** True when the tokens between `open` and `close` are one expression: no comma or `in` of their own. */
function wholeExpression(code: Token[], open: number, close: number): boolean {
  const first = code[open + 1];
  if (open + 1 >= close || !first || isPunct(first, "{")) return false;
  let depth = 0;
  for (let index = open + 1; index < close; index += 1) {
    const token = code[index] as Token;
    if (token.kind === "template") {
      if (token.text.startsWith("}")) depth -= 1;
      if (token.text.endsWith("${")) depth += 1;
    } else if (token.kind === "punct") {
      if (["(", "[", "{"].includes(token.text)) depth += 1;
      else if ([")", "]", "}"].includes(token.text)) depth -= 1;
      else if (depth === 0 && token.text === ",") return false;
    } else if (depth === 0 && token.kind === "word" && token.text === "in") {
      return false;
    }
  }
  return true;
}

function redundant(code: Token[], open: number, close: number): boolean {
  const after = code[close + 1];
  return (
    code[open]?.key === "(" &&
    code[close]?.key === ")" &&
    opensExpression(code, open) &&
    (after === undefined ||
      (after.kind === "punct" && AFTER.has(after.text))) &&
    wholeExpression(code, open, close)
  );
}

/**
 * The tokens without the redundant grouping parentheses. The first token
 * kept inside a dropped pair is copied with the `(` as `openGroups`; comments
 * are left where they are.
 */
export function dropRedundantParentheses(tokens: Token[]): Token[] {
  const code = tokens.filter((token) => token.kind !== "comment");
  const pairs: [number, number][] = [];
  const stack: number[] = [];
  code.forEach((token, index) => {
    if (isPunct(token, "(")) stack.push(index);
    else if (isPunct(token, ")")) {
      const open = stack.pop();
      if (open !== undefined && redundant(code, open, index)) {
        pairs.push([open, index]);
      }
    }
  });
  if (pairs.length === 0) return tokens;
  const dropped = new Set(pairs.flat().map((index) => code[index] as Token));
  const opens = new Map<Token, Token[]>();
  for (const [open, close] of pairs) {
    const inside = code.slice(open + 1, close).filter((t) => !dropped.has(t));
    const first = inside[0] as Token;
    opens.set(first, [...(opens.get(first) ?? []), code[open] as Token]);
  }
  const result: Token[] = [];
  for (const token of tokens) {
    if (dropped.has(token)) continue;
    const openGroups = opens.get(token);
    if (openGroups) result.push({ ...token, openGroups });
    else result.push(token);
  }
  return result;
}

/** One advisory per pair of equal tokens where the sides differ in the redundant parentheses that open before it. */
export function groupFindings(
  base: Token[],
  head: Token[],
  pairs: { base: number; head: number }[],
): Finding[] {
  const findings: Finding[] = [];
  for (const pair of pairs) {
    const was = base[pair.base]?.openGroups ?? [];
    const now = head[pair.head]?.openGroups ?? [];
    if (was.length === now.length) continue;
    const group = (now.length > was.length ? now : was)[0] as Token;
    findings.push({
      label: "normalized redundant parentheses",
      fails: false,
      advisory: true,
      detail: `${group.file}:${group.line}: ${now.length > was.length ? "added in the head" : "removed from the head"}`,
      removed: [],
      added: [],
    });
  }
  return findings;
}
