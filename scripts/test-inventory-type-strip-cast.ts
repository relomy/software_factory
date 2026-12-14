// Parentheses that only a type cast needed. The stripper turns ` as Error` into
// blanks and leaves `(error ).message`, which no untyped original has. Under
// --strip-types the parentheses of a cast of a plain name or member chain that
// stands alone in a grouping pair are blanked, and each is flagged as an
// advisory with its source line, so a reviewer still sees the cast. Nothing
// wider is touched: a call's parentheses, `if (x as T)`, `(a + b as T).c` and
// `(await x as T).y` keep theirs and stay a difference.
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";

// A word before `(` that leaves it a grouping parenthesis, not a call or a statement head.
const GROUPING_AFTER = new Set(["return", "typeof", "await", "throw", "yield"]);
// A word that makes a name chain an expression of its own (`await x`, `new x`).
const OPERATORS = new Set([
  "await",
  "typeof",
  "new",
  "void",
  "delete",
  "yield",
  "as",
  "satisfies",
  "in",
  "instanceof",
  "of",
]);

export type CastParentheses = { text: string; flags: Finding[] };

/** Offsets in `text` of each raw index, as the lexer counts them (CRLF and CR read as LF). */
function lexerOffsets(text: string): number[] {
  const raw: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\r" && text[index + 1] === "\n") continue;
    raw.push(index);
  }
  return raw;
}

const isChain = (token: Token) =>
  (token.kind === "word" && !OPERATORS.has(token.text)) ||
  [".", "?.", "!"].includes(token.text);

function groupsOnly(code: Token[], open: number, from: number): boolean {
  const before = code[open - 1];
  const grouping =
    !before ||
    (before.kind === "word" && GROUPING_AFTER.has(before.text)) ||
    (before.kind === "template" && before.text.endsWith("${")) ||
    (before.kind === "punct" && ![")", "]", "}"].includes(before.text));
  const inside = code.slice(open + 1, from);
  return (
    grouping &&
    inside.length > 0 &&
    inside.every(isChain) &&
    inside.some((token) => token.kind === "word")
  );
}

/** The index of the `)` closing the group that holds `from`, if the type up to it is one. */
function closer(code: Token[], from: number): number | undefined {
  let depth = 0;
  for (let index = from + 1; index < code.length; index += 1) {
    const text = code[index]!.text;
    if (["(", "[", "{"].includes(text)) depth += 1;
    else if ([")", "]", "}"].includes(text)) {
      if (depth === 0) return text === ")" ? index : undefined;
      depth -= 1;
    } else if (depth === 0 && [",", ";"].includes(text)) return undefined;
  }
  return undefined;
}

export function castParentheses(
  path: string,
  original: string,
  stripped: string,
): CastParentheses {
  if (original.length !== stripped.length) return { text: stripped, flags: [] };
  const raw = lexerOffsets(original);
  const lines = original.split(/[\n\r\u2028\u2029]/);
  const code = lex(original, path).filter((token) => token.kind !== "comment");
  const blank = new Set<number>();
  const flags: Finding[] = [];
  code.forEach((token, index) => {
    if (token.kind !== "word" || token.text !== "as") return;
    const erased = stripped.slice(raw[token.start]!, raw[token.end - 1]! + 1);
    if (!/^\s+$/.test(erased)) return;
    let open = index - 1;
    while (open >= 0 && isChain(code[open]!)) open -= 1;
    const close = closer(code, index);
    if (open < 0 || code[open]!.text !== "(" || close === undefined) return;
    if (!groupsOnly(code, open, index)) return;
    blank.add(raw[code[open]!.start]!);
    blank.add(raw[code[close]!.start]!);
    flags.push({
      label: "erased cast parentheses",
      fails: false,
      advisory: true,
      detail: `${path}:${token.line}: ${(lines[token.line - 1] ?? "").trim()}`,
      removed: [],
      added: [],
    });
  });
  if (blank.size === 0) return { text: stripped, flags };
  const chars = [...stripped];
  for (const at of blank) chars[at] = " ";
  return { text: chars.join(""), flags };
}
