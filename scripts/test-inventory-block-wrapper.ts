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

/** The names of the function's own parameters, as the first level of its list. */
export function parameters({ code }: Statement): Set<string> {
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

/** `const { a, b: c, d = 0 } = param;` with `param` a parameter of the function. */
export function destructures(
  { code }: Statement,
  params: Set<string>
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
      const value = pattern[i + 1];
      const literal =
        value?.kind === "number" ||
        value?.kind === "string" ||
        (value?.kind === "word" && LITERAL_WORDS.has(value.text));
      if (
        !literal ||
        ![",", "}", "]", undefined].includes(pattern[i + 2]?.text)
      ) {
        return false;
      }
      i += 1;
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
      : entry.length === 1 && isName(entry[0])
  );
}
