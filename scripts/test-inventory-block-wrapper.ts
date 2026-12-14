// What the extracted function may add around the block, and nothing that can
// run code: a destructuring of its own parameters before (plain names, defaults
// only literals) and one final `return` of plain names after.
import type { Token } from "./test-inventory-lexer.ts";
import type { Statement } from "./test-inventory-source.ts";

const NOT_NAMES = new Set([
  "await",
  "new",
  "typeof",
  "void",
  "delete",
  "function",
  "class",
  "async",
  "yield",
  "import",
]);
const LITERAL_WORDS = new Set(["true", "false", "null", "undefined"]);

const isName = (token: Token | undefined): boolean =>
  token?.kind === "word" && !NOT_NAMES.has(token.text);

// The bare parameter of an arrow head (`options => {...}`, `async options => ...`):
// the `=>` comes before any parenthesis, so the first `(` belongs to the body.
function bareParameter(code: Token[]): Token | undefined {
  const open = code.findIndex((token) => token.text === "(");
  const arrow = code.findIndex((token) => token.text === "=>");
  const before = code[arrow - 1];
  return arrow > 0 && (open < 0 || arrow < open) && before?.kind === "word"
    ? before
    : undefined;
}

/** The names of the function's own parameters, as the first level of its list. */
export function parameters({ code }: Statement): Set<string> {
  const bare = bareParameter(code);
  if (bare) return new Set([bare.text]);
  const names = new Set<string>();
  const open = code.findIndex((token) => token.text === "(");
  let depth = 0;
  for (const [i, token] of code.entries()) {
    if (i < open) continue;
    if (["(", "{", "["].includes(token.text)) depth += 1;
    else if ([")", "}", "]"].includes(token.text)) depth -= 1;
    else if (
      depth === 1 &&
      token.kind === "word" &&
      ["(", ",", "..."].includes(code[i - 1]?.text ?? "")
    ) {
      names.add(token.text);
    }
    if (depth === 0 && i > open) break;
  }
  return names;
}

// A default that is a literal: after the `=` at `at`, how many tokens it
// takes, or 0 when it is anything that can run code (a call, a name, a member,
// a regular expression, a template with expressions, a tagged template).
export function literalDefault(tokens: Token[], at: number): number {
  const [first, second] = [tokens[at + 1], tokens[at + 2]];
  let length = 0;
  if (!first) length = 0;
  else if (first.kind === "number" || first.kind === "string") length = 1;
  else if (first.kind === "template" && !first.text.endsWith("${")) length = 1;
  else if (first.kind === "word" && LITERAL_WORDS.has(first.text)) length = 1;
  else if (first.text === "-" && second?.kind === "number") length = 2;
  else if (first.text === "[" && second?.text === "]") length = 2;
  else if (first.text === "{" && second?.text === "}") length = 2;
  const after = tokens[at + 1 + length]?.text;
  return length > 0 && [",", ")", "}", "]", undefined].includes(after)
    ? length
    : 0;
}

/** The defaults in the function's parameter list that are not literals. */
export function unsafeDefaults({ code }: Statement): Token[][] {
  if (bareParameter(code)) return [];
  const open = code.findIndex((token) => token.text === "(");
  const found: Token[][] = [];
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const token = code[i] as Token;
    if (["(", "{", "["].includes(token.text)) depth += 1;
    else if ([")", "}", "]"].includes(token.text)) depth -= 1;
    if (depth === 0) break;
    if (
      token.kind !== "punct" ||
      token.text !== "=" ||
      literalDefault(code, i)
    ) {
      continue;
    }
    let level = 0;
    let end = i + 1;
    for (; end < code.length; end += 1) {
      const next = code[end] as Token;
      if (["(", "{", "["].includes(next.text)) level += 1;
      else if ([")", "}", "]"].includes(next.text)) level -= 1;
      if (level < 0 || (level === 0 && next.text === ",")) break;
    }
    found.push(code.slice(i, end));
  }
  return found;
}

/** `const { a, b: c, d = 0 } = param;` with `param` a parameter of the function. */
export function destructures(
  { code }: Statement,
  params: Set<string>,
): boolean {
  if (!["const", "let", "var"].includes(code[0]?.text ?? "")) return false;
  if (!["{", "["].includes(code[1]?.text ?? "")) return false;
  let depth = 0;
  let close = -1;
  for (const [i, token] of code.entries()) {
    if (i < 1) continue;
    if (["{", "["].includes(token.text)) depth += 1;
    if (["}", "]"].includes(token.text)) depth -= 1;
    if (depth === 0) {
      close = i;
      break;
    }
  }
  const source = code[close + 2];
  const rest = code.slice(close + 1);
  const ends =
    rest.length === 3 || (rest.length === 4 && rest[3]?.text === ";");
  if (close < 0 || !ends || rest[0]?.text !== "=" || !source) return false;
  if (!isName(source) || !params.has(source.text)) return false;
  const pattern = code.slice(2, close);
  for (let i = 0; i < pattern.length; i += 1) {
    const token = pattern[i] as Token;
    if (token.text === "=") {
      const length = literalDefault(pattern, i);
      if (length === 0) return false;
      i += length;
    } else if (
      token.kind !== "word" &&
      ![",", ":", "{", "}", "[", "]", "..."].includes(token.text)
    ) {
      return false;
    }
  }
  return true;
}

/** `return;`, `return name;`, `return { a, b: c };` or `return [a, b];`. */
export function returns({ code }: Statement): boolean {
  if (code[0]?.text !== "return") return false;
  const body = code.slice(1, code.at(-1)?.text === ";" ? -1 : undefined);
  if (body.length === 0) return true;
  if (body.length === 1) return isName(body[0]);
  const [open, close] = [body[0]?.text, body.at(-1)?.text];
  const inner = body.slice(1, -1);
  const object = open === "{" && close === "}";
  if (!object && !(open === "[" && close === "]")) return false;
  const entries: Token[][] = [[]];
  for (const token of inner) {
    if (token.text === ",") entries.push([]);
    else entries.at(-1)?.push(token);
  }
  if (entries.at(-1)?.length === 0) entries.pop();
  return entries.every((entry) =>
    object && entry.length === 3
      ? isName(entry[0]) && entry[1]?.text === ":" && isName(entry[2])
      : entry.length === 1 && isName(entry[0]),
  );
}
