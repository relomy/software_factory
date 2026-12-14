// The optional type-strip pre-step of the move proof. A `.ts` head is stripped
// of its types so it can be compared in order with an untyped original. What
// remains different is advisory: runtime differences are listed for the PR body
// to justify, not gated, except those a pair's gate holds (a block's, a moved
// method's or constructor's: test-inventory-method-gate.ts). `!` and
// `satisfies` erase silently and can hide a
// weaker static contract, so each is flagged with its source line; so are the
// parentheses of a cast, which are removed (test-inventory-type-strip-cast.ts).
// A strip error (an enum, a parameter property) is kept apart from any diff.
import { stripTypeScriptTypes } from "node:module";
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import { castParentheses } from "./test-inventory-normalize.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import { errorMessageText } from "../coordinator/error-output.ts";

const TYPESCRIPT = /\.[cm]?ts$/;
// A `!` after one of these words is the logical not of what follows.
const BEFORE_PREFIX_NOT = new Set([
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

export type HeadText = {
  text: string;
  /** True when the text is what the stripper left of a `.ts` file. */
  stripped: boolean;
  /** `!` and `satisfies` the stripper erased, as advisory findings. */
  flags: Finding[];
  /** Why the file could not be stripped; the text is then as written. */
  error?: string;
};

// The only call to the stripper (experimental; it emits an ExperimentalWarning).
// A Node upgrade that renames or changes it touches this function alone. Types
// become whitespace, so every line of the result is a line of the input.
export function stripTypes(text: string): string {
  return stripTypeScriptTypes(text, { mode: "strip" });
}

export function prepareHead(
  path: string,
  text: string,
  enabled: boolean,
): HeadText {
  if (!enabled || !TYPESCRIPT.test(path)) {
    return { text, stripped: false, flags: [] };
  }
  try {
    const cast = castParentheses(path, text, stripTypes(text));
    return {
      text: cast.text,
      stripped: true,
      flags: [...erasures(path, text), ...cast.flags],
    };
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = errorMessageText(error);
    const reason = message.split(/\r?\n/)[0]?.trim() ?? message;
    return {
      text,
      stripped: false,
      flags: [],
      error: `${path}: ${reason}${code ? ` (${code})` : ""}`,
    };
  }
}

/**
 * What differs after stripping is advisory; the flags are added to the list.
 * A finding in `gated` (a block comparison's) keeps failing.
 */
export function advise(
  result: MoveComparison,
  heads: HeadText[],
  gated: ReadonlySet<Finding> = new Set(),
): MoveComparison {
  if (!heads.some((head) => head.stripped)) return result;
  return {
    ...result,
    findings: [
      ...result.findings.map((finding) => {
        if (!finding.fails || gated.has(finding)) return finding;
        if (commentOnly(finding)) {
          return { ...finding, fails: false, label: "comment" };
        }
        return {
          ...finding,
          fails: false,
          advisory: true,
          label: `runtime difference: ${finding.label}`,
        };
      }),
      ...heads.flatMap((head) => head.flags),
    ],
  };
}

// A hashbang is lexed as a comment but is read by the launcher, so changing or
// removing it stays a runtime difference.
const isComment = (token: Token) =>
  token.kind === "comment" && !token.text.startsWith("#!");

// Comments cannot change runtime behaviour: a difference made only of them is
// listed, not counted. One that mixes a comment with code is not comment-only.
export function commentOnly(finding: Finding): boolean {
  const tokens = [...finding.removed, ...finding.added];
  return tokens.length > 0 && tokens.every(isComment);
}

function erasures(path: string, text: string): Finding[] {
  const lines = text.split(/[\n\r\u2028\u2029]/);
  const code = lex(text, path).filter((token) => token.kind !== "comment");
  const found: Finding[] = [];
  code.forEach((token, index) => {
    const label = erased(token, code[index - 1], code[index + 1]);
    if (!label) return;
    const line = (lines[token.line - 1] ?? "").trim();
    found.push({
      label,
      fails: false,
      advisory: true,
      detail: `${path}:${token.line}: ${line}`,
      removed: [],
      added: [],
    });
  });
  return found;
}

function erased(
  token: Token,
  before: Token | undefined,
  after: Token | undefined,
): string | undefined {
  if (token.kind === "punct" && token.text === "!" && before) {
    const operand =
      (before.kind === "word" && !BEFORE_PREFIX_NOT.has(before.text)) ||
      before.text === ")" ||
      before.text === "]";
    return operand ? "erased non-null assertion" : undefined;
  }
  if (token.kind === "word" && token.text === "satisfies" && before) {
    const operand =
      ["word", "number", "string", "template", "regex"].includes(before.kind) ||
      [")", "]", "}"].includes(before.text);
    const member = [":", "(", "=", ","].includes(after?.text ?? "");
    return operand && !member ? "erased satisfies" : undefined;
  }
  return undefined;
}
