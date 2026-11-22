// A small JavaScript and TypeScript lexer for the move proof. It splits source
// text into tokens and keeps the text of every literal (string, template,
// regular expression, comment) exactly, so whitespace outside literals is the
// only thing the comparison ignores. It does not parse: Node ships no parser and
// the compiler API is not available in TypeScript 7.

export type TokenKind =
  "word" | "number" | "string" | "template" | "regex" | "comment" | "punct";

export type Token = {
  kind: TokenKind;
  text: string;
  /** What two tokens must share to count as equal. */
  key: string;
  file: string;
  /** Offsets in the text with CRLF and CR read as LF. */
  start: number;
  end: number;
  /** 1-based, JavaScript line terminators (LF, CR, LS, PS; CRLF counts once). */
  line: number;
  endLine: number;
  /** Set on a leading `export` modifier of a top-level declaration. */
  role?: "export";
};

const TERMINATOR = /[\n\r\u2028\u2029]/;
const SPACE = /[\s﻿]/;
const WORD_START = /[\p{ID_Start}$_\\#]/u;
const WORD_PART = /[\p{ID_Continue}$\\]|‌|‍/u;
const NUMBER =
  /^(?:0[xXbBoO][\da-fA-F_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?)/;
const OPERATORS = [
  ">>>=",
  "...",
  "===",
  "!==",
  "**=",
  "<<=",
  ">>=",
  ">>>",
  "&&=",
  "||=",
  "??=",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
  ">>",
  "**",
];
// A line break after one of these words ends the statement (ASI), so it counts.
const RESTRICTED = new Set(["return", "throw", "break", "continue", "yield"]);
// After one of these a slash could divide or start a regular expression.
const AMBIGUOUS_BEFORE_SLASH = new Set([")", "]", "}", "++", "--"]);
// After one of these words a slash starts a regular expression.
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

// CRLF and a lone CR read as one LF in a template literal's value and as one
// line terminator everywhere else, so one spelling is enough.
export function lex(source: string, file: string): Token[] {
  const text = source.replace(/\r\n?/g, "\n");
  const lineStarts = [0];
  for (const match of text.matchAll(/[\n\u2028\u2029]/g)) {
    lineStarts.push(match.index + 1);
  }
  const lineAt = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((lineStarts[mid] ?? 0) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const tokens: Token[] = [];
  // One entry per open `{`: true when it is a template substitution.
  const braces: boolean[] = [];
  let pos = 0;

  let lastEnd = 0;
  // While a slash may have started a regular expression, whitespace until the
  // end of its line counts, so a misread can only produce a difference.
  let exactUntil = 0;
  const lastCode = () => tokens.findLast((token) => token.kind !== "comment");
  const push = (kind: TokenKind, start: number, end: number, key?: string) => {
    const raw = text.slice(start, end);
    const previous = lastCode();
    const gap = text.slice(previous?.end ?? 0, start);
    let prefix = "";
    if (kind !== "comment" && start < exactUntil) {
      prefix += `\u0001${text.slice(lastEnd, start)}\u0001`;
    }
    const lineBreak = TERMINATOR.test(gap);
    if (kind !== "comment" && lineBreak && previous?.kind === "word") {
      if (RESTRICTED.has(previous.text)) prefix += "\n";
    }
    if (lineBreak && kind === "punct" && (raw === "++" || raw === "--")) {
      prefix += "\n";
    }
    tokens.push({
      kind,
      text: raw,
      key: prefix + (key ?? raw),
      file,
      start,
      end,
      line: lineAt(start),
      endLine: lineAt(Math.max(start, end - 1)),
    });
    lastEnd = end;
    pos = end;
  };

  while (pos < text.length) {
    const char = text[pos] as string;
    const next = text[pos + 1];
    if (SPACE.test(char)) {
      pos += 1;
    } else if (char === "#" && pos === 0 && next === "!") {
      push("comment", pos, endOfLine(text, pos));
    } else if (char === "/" && next === "/") {
      const end = endOfLine(text, pos);
      push("comment", pos, end, text.slice(pos, end).trimEnd());
    } else if (char === "/" && next === "*") {
      const close = text.indexOf("*/", pos + 2);
      const end = close < 0 ? text.length : close + 2;
      push("comment", pos, end, blockCommentKey(text.slice(pos, end)));
    } else if (char === '"' || char === "'") {
      push("string", pos, endOfString(text, pos));
    } else if (char === "`") {
      pushTemplate(pos);
    } else if (char === "}" && braces.at(-1) === true) {
      braces.pop();
      pushTemplate(pos);
    } else if (char === "/" && regexAllowed(lastCode())) {
      push("regex", pos, endOfRegex(text, pos));
    } else if (/\d/.test(char) || (char === "." && /\d/.test(next ?? ""))) {
      push(
        "number",
        pos,
        pos + (NUMBER.exec(text.slice(pos))?.[0].length ?? 1)
      );
    } else if (WORD_START.test(char)) {
      let end = pos + 1;
      while (end < text.length && WORD_PART.test(text[end] as string)) end += 1;
      push("word", pos, end);
    } else {
      const operator = OPERATORS.find((op) => text.startsWith(op, pos));
      const end = pos + (operator?.length ?? 1);
      if (char === "{") braces.push(false);
      else if (char === "}") braces.pop();
      const ambiguous =
        char === "/" && AMBIGUOUS_BEFORE_SLASH.has(lastCode()?.text ?? "");
      push("punct", pos, end);
      if (ambiguous) exactUntil = endOfLine(text, end);
    }
  }
  return tokens;

  // Scans from a backtick or from the `}` that closes a substitution.
  function pushTemplate(start: number): void {
    let end = start + 1;
    while (end < text.length) {
      const char = text[end];
      if (char === "\\") end += 2;
      else if (char === "`") {
        end += 1;
        break;
      } else if (char === "$" && text[end + 1] === "{") {
        end += 2;
        braces.push(true);
        break;
      } else end += 1;
    }
    push("template", start, Math.min(end, text.length));
  }
}

function endOfLine(text: string, from: number): number {
  let end = from;
  while (end < text.length && !TERMINATOR.test(text[end] as string)) end += 1;
  return end;
}

function endOfString(text: string, from: number): number {
  const quote = text[from];
  let end = from + 1;
  while (end < text.length) {
    const char = text[end] as string;
    if (char === "\\") end += 2;
    else if (char === quote) return end + 1;
    else if (char === "\n") return end;
    else end += 1;
  }
  return text.length;
}

function endOfRegex(text: string, from: number): number {
  let end = from + 1;
  let inClass = false;
  while (end < text.length) {
    const char = text[end] as string;
    if (char === "\\") end += 2;
    else if (char === "\n") return end;
    else if (char === "[") {
      inClass = true;
      end += 1;
    } else if (char === "]") {
      inClass = false;
      end += 1;
    } else if (char === "/" && !inClass) {
      end += 1;
      while (end < text.length && /[a-z]/i.test(text[end] as string)) end += 1;
      return end;
    } else end += 1;
  }
  return text.length;
}

function regexAllowed(previous: Token | undefined): boolean {
  if (previous === undefined) return true;
  switch (previous.kind) {
    case "number":
    case "string":
    case "regex":
    case "template":
      return previous.kind === "template" && previous.text.endsWith("${");
    case "word":
      return REGEX_AFTER_WORD.has(previous.text);
    default:
      return ![")", "]", "}", "++", "--"].includes(previous.text);
  }
}

// Indentation inside a block comment moves with the code around it.
function blockCommentKey(comment: string): string {
  return comment
    .split("\n")
    .map((line, index) => (index === 0 ? line.trimEnd() : line.trim()))
    .join("\n");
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
