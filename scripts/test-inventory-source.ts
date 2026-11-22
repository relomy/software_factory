// The top-level structure of a source file, found from its tokens: statements,
// the symbols and test titles they declare, and import declarations. A
// statement ends at a `;` or at the `}` that closes a block-bodied declaration,
// which holds for formatted code (the repository runs Prettier). A statement
// found wrongly shows up as a difference in the comparison, never as a pass.
import { lex, type Token } from "./test-inventory-lexer.ts";

export type Statement = {
  /** Code and comments, in source order, including leading comments. */
  tokens: Token[];
  code: Token[];
  symbols: string[];
  /** The title when the statement is a top-level `test(...)` call. */
  title?: string;
};

export type ImportDeclaration = {
  specifier: string;
  /** Everything between `import` and the module specifier, `from` included. */
  clause: string;
  /** Import attributes after the module specifier. */
  attributes: string;
  tokens: Token[];
  sideEffect: boolean;
};

export type ParsedSource = {
  file: string;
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

export function parseSource(file: string, source: string): ParsedSource {
  const tokens = lex(source, file);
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
    statements.push(buildStatement([...pending, ...current], code));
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

  const imports: ImportDeclaration[] = [];
  const kept: Statement[] = [];
  for (const statement of statements) {
    const declaration = asImport(statement.code);
    if (declaration) {
      imports.push(declaration);
      // Its comments stay in the comparison; only its code is compared apart.
      statement.tokens = statement.tokens.filter((t) => t.kind === "comment");
      statement.code = [];
    }
    kept.push(statement);
  }
  return {
    file,
    lines: source.replace(/\r\n?/g, "\n").split(/[\n\u2028\u2029]/),
    statements: kept,
    imports,
    trailing: pending,
  };
}

function previousEndLine(previous: Statement): number {
  return previous.tokens.at(-1)?.endLine ?? 0;
}

function buildStatement(tokens: Token[], code: Token[]): Statement {
  const first = code[0];
  const second = code[1];
  if (
    first?.text === "export" &&
    second !== undefined &&
    !["{", "*", "default", "="].includes(second.text)
  ) {
    first.role = "export";
  }
  const statement: Statement = { tokens, code, symbols: declaredNames(code) };
  const title = testTitle(code);
  if (title !== undefined) statement.title = title;
  return statement;
}

function headWord(code: Token[]): { word: string | undefined; at: number } {
  let at = 0;
  while (code[at] && MODIFIERS.has(code[at]!.text)) at += 1;
  return { word: code[at]?.text, at };
}

function isBlockDeclaration(code: Token[]): boolean {
  const { word } = headWord(code);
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

function testTitle(code: Token[]): string | undefined {
  const root = code[0];
  if (root?.kind !== "word" || !TEST_CALLEES.has(root.text)) return undefined;
  let at = 1;
  while (code[at]?.text === "." && code[at + 1]?.kind === "word") at += 2;
  const title = code[at + 1];
  if (code[at]?.text !== "(" || !title) return undefined;
  if (title.kind === "string") return unquote(title.text);
  if (title.kind === "template" && !title.text.endsWith("${")) {
    return unquote(title.text);
  }
  return undefined;
}

// The value of a string or substitution-free template literal.
export function unquote(literal: string): string {
  return literal
    .slice(1, -1)
    .replace(
      /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\n)|(.))/gs,
      (_match, braced, unicode, hex, continuation, other) => {
        if (braced ?? unicode ?? hex) {
          return String.fromCodePoint(parseInt(braced ?? unicode ?? hex, 16));
        }
        if (continuation !== undefined) return "";
        const simple: Record<string, string> = {
          n: "\n",
          t: "\t",
          r: "\r",
          b: "\b",
          f: "\f",
          v: "\v",
          "0": "\0",
        };
        return simple[other as string] ?? (other as string);
      }
    );
}

function asImport(code: Token[]): ImportDeclaration | undefined {
  if (code[0]?.text !== "import") return undefined;
  const second = code[1];
  if (!second || second.text === "(" || second.text === ".") return undefined;
  const at = code.findIndex((token, i) => i > 0 && token.kind === "string");
  const specifier = code[at];
  if (!specifier) return undefined;
  const clauseTokens = code.slice(1, at);
  return {
    specifier: specifier.text,
    clause: clauseTokens.map((token) => token.key).join(" "),
    attributes: code
      .slice(at + 1)
      .filter((token) => token.text !== ";")
      .map((token) => token.key)
      .join(" "),
    tokens: code,
    sideEffect: clauseTokens.length === 0,
  };
}
