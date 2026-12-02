// The top-level structure of a source file, found from its tokens: statements,
// the symbols and test titles they declare, and import declarations. A
// statement ends at a `;` or at the `}` that closes a block-bodied declaration,
// which holds for formatted code (the repository runs Prettier). A statement
// found wrongly shows up as a difference in the comparison, never as a pass.
import {
  asImport,
  type ImportDeclaration,
} from "./test-inventory-import-syntax.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import { dropTrailingCommas } from "./test-inventory-normalize.ts";
import { unquote } from "./test-inventory-unquote.ts";

export type Statement = {
  /** Code and comments, in source order, including leading comments. */
  tokens: Token[];
  code: Token[];
  symbols: string[];
  /**
   * Titles of the `test(...)` calls the statement holds: its own when it is one,
   * or those inside a top-level `for` loop. A template title is as written in
   * the source, so `${provider}: works` selects a loop over providers.
   */
  titles: string[];
};

export type ParsedSource = {
  file: string;
  /** The text with CRLF and CR read as LF. */
  text: string;
  lines: string[];
  statements: Statement[];
  imports: ImportDeclaration[];
  /** Comments after the last statement. */
  trailing: Token[];
};

const MODIFIERS = new Set([
  "export",
  "default",
  "declare",
  "async",
  "abstract",
]);
const BLOCK_DECLARATIONS = new Set([
  "function",
  "class",
  "interface",
  "enum",
  "namespace",
  "module",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "{",
]);
const CONTINUES_BLOCK = new Set(["else", "catch", "finally"]);
const TEST_CALLEES = new Set(["test", "it", "describe", "suite"]);
const OPENERS = new Set(["{", "(", "["]);
const CLOSERS = new Set(["}", ")", "]"]);

/**
 * Groups tokens into statements. `text` is the source the tokens were lexed
 * from, with line terminators read as LF; the tokens may be those inside a
 * function body.
 */
export function groupStatements(
  tokens: Token[],
  text: string
): { statements: Statement[]; trailing: Token[] } {
  const statements: Statement[] = [];
  let pending: Token[] = [];
  let current: Token[] = [];
  let depth = 0;

  // A comment on the line where the previous statement ends belongs to it.
  const takeTrailing = () => {
    const previous = statements.at(-1);
    if (!previous) return;
    const sameLine = pending.findIndex(
      (comment) => comment.line !== previousEndLine(previous)
    );
    const count = sameLine < 0 ? pending.length : sameLine;
    previous.tokens.push(...pending.splice(0, count));
  };
  const finish = () => {
    takeTrailing();
    const code = current.filter((token) => token.kind !== "comment");
    statements.push(buildStatement([...pending, ...current], code, text));
    pending = [];
    current = [];
  };

  tokens.forEach((token, index) => {
    if (token.kind === "comment") {
      (current.length === 0 ? pending : current).push(token);
      return;
    }
    current.push(token);
    if (token.kind === "template") {
      if (token.text.startsWith("}")) depth -= 1;
      if (token.text.endsWith("${")) depth += 1;
    } else if (token.kind === "punct") {
      if (OPENERS.has(token.text)) depth += 1;
      else if (CLOSERS.has(token.text)) depth -= 1;
    }
    if (depth !== 0) return;
    const code = current.filter((t) => t.kind !== "comment");
    const closesBlock = token.text === "}" && isBlockDeclaration(code);
    const continues =
      closesBlock && continuesAfter(tokens.slice(index + 1), code);
    if (token.text === ";" || (closesBlock && !continues)) finish();
  });
  if (current.length > 0) finish();
  takeTrailing();

  return { statements, trailing: pending };
}

export function parseSource(file: string, source: string): ParsedSource {
  const text = source.replace(/\r\n?/g, "\n");
  const all = dropTrailingCommas(lex(source, file));
  // A shebang is not a comment of the first import: an import inserted after
  // it must not move it.
  const [first] = all;
  const shebang =
    first?.kind === "comment" &&
    first.start === 0 &&
    first.text.startsWith("#!")
      ? first
      : undefined;
  const { statements, trailing } = groupStatements(
    shebang ? all.slice(1) : all,
    text
  );

  const imports: ImportDeclaration[] = [];
  for (const statement of statements) {
    const declaration = asImport(statement.code, file);
    if (!declaration) continue;
    // The comments travel with the import, which is compared apart.
    declaration.comments = statement.tokens.filter((t) => t.kind === "comment");
    imports.push(declaration);
    statement.tokens = [];
    statement.code = [];
  }
  return {
    file,
    text,
    lines: text.split(/[\n\u2028\u2029]/),
    statements,
    imports,
    trailing: shebang ? [shebang, ...trailing] : trailing,
  };
}

function previousEndLine(previous: Statement): number {
  return previous.tokens.at(-1)?.endLine ?? 0;
}

function buildStatement(
  tokens: Token[],
  code: Token[],
  text: string
): Statement {
  const first = code[0];
  const second = code[1];
  if (
    first?.text === "export" &&
    second !== undefined &&
    !["{", "*", "default", "="].includes(second.text)
  ) {
    first.role = "export";
  }
  return {
    tokens,
    code,
    symbols: declaredNames(code),
    titles: testTitles(code, text),
  };
}

function headWord(code: Token[]): { word: string | undefined; at: number } {
  let at = 0;
  while (code[at] && MODIFIERS.has(code[at]!.text)) at += 1;
  return { word: code[at]?.text, at };
}

function isBlockDeclaration(code: Token[]): boolean {
  const { word, at } = headWord(code);
  // `export { a, b } from "x";` and `export default { … };` end at their `;`.
  if (word === "{" && at > 0) return false;
  return word !== undefined && BLOCK_DECLARATIONS.has(word);
}

function continuesAfter(rest: Token[], code: Token[]): boolean {
  const next = rest.find((token) => token.kind !== "comment");
  if (!next) return false;
  const { word } = headWord(code);
  if (word === "do") return next.text === "while";
  return (word === "if" || word === "try") && CONTINUES_BLOCK.has(next.text);
}

function declaredNames(code: Token[]): string[] {
  const { word, at } = headWord(code);
  if (word === undefined) return [];
  if (
    ["function", "class", "interface", "enum", "namespace", "type"].includes(
      word
    )
  ) {
    const name = code[at + 1]?.text === "*" ? code[at + 2] : code[at + 1];
    return name?.kind === "word" ? [name.text] : [];
  }
  if (!["const", "let", "var"].includes(word)) return [];
  const names: string[] = [];
  let depth = 0;
  let expectName = true;
  for (const token of code.slice(at + 1)) {
    if (token.kind === "punct" && OPENERS.has(token.text)) depth += 1;
    else if (token.kind === "punct" && CLOSERS.has(token.text)) depth -= 1;
    else if (depth === 0 && token.text === ",") expectName = true;
    else if (depth === 0 && expectName && token.kind === "word") {
      names.push(token.text);
      expectName = false;
    }
  }
  return names;
}

// A statement that is a `test(...)` call has that title; one that starts with
// `for` has the titles of the test calls in its body.
function testTitles(code: Token[], text: string): string[] {
  const loop = headWord(code).word === "for";
  const titles: string[] = [];
  for (let at = 0; at < code.length; at += 1) {
    if (!loop && at > 0) break;
    const title = titleAt(code, at, text);
    if (title !== undefined) titles.push(title);
  }
  return titles;
}

function titleAt(
  code: Token[],
  from: number,
  text: string
): string | undefined {
  const root = code[from];
  if (root?.kind !== "word" || !TEST_CALLEES.has(root.text)) return undefined;
  if (code[from - 1]?.text === ".") return undefined;
  let at = from + 1;
  while (code[at]?.text === "." && code[at + 1]?.kind === "word") at += 2;
  const title = code[at + 1];
  if (code[at]?.text !== "(" || !title) return undefined;
  if (title.kind === "string") return unquote(title.text);
  if (title.kind !== "template") return undefined;
  if (!title.text.endsWith("${")) return unquote(title.text);
  // A template with substitutions: its text between the backticks, as written.
  let level = 1;
  for (let j = at + 2; j < code.length; j += 1) {
    const piece = code[j] as Token;
    if (piece.kind !== "template") continue;
    if (piece.text.startsWith("}")) level -= 1;
    if (piece.text.endsWith("${")) level += 1;
    if (level === 0) return text.slice(title.start + 1, piece.end - 1);
  }
  return undefined;
}
