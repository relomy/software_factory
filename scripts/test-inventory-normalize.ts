// The one place that normalizes tokens which carry no runtime meaning, before
// the move proof compares anything. Three classes, all reported as an advisory
// where the two sides disagree about them and silent where they agree:
//
// - A trailing comma before `)`, `]` or `}` (prettier adds one to a call, array
//   or object it breaks across lines). `dropTrailingCommas` takes it out of the
//   token stream at the source (`parseSource`) and notes it on the token before
//   it, so the block, symbol and method-wrapper comparisons all read the same
//   normalized tokens. `formattingFindings` lists a note one side has and the
//   other lacks.
// - Redundant grouping parentheses, the ones that group nothing (`=> (c ? a : b)`
//   and `x = (await f()) ;` left by a stripped cast): `dropRedundantParentheses`
//   (test-inventory-normalize-groups.ts) takes them out of the same token
//   stream under the same rule and `groupFindings` lists a pair only one side
//   had. Only a pair that stands for a whole expression goes; a call's, a
//   sequence's, an object body's and any that an operator, `?.` or a call
//   follows keep theirs.
// - The parentheses a stripped cast leaves behind, `(x as T).y` -> `(x ).y`,
//   under --strip-types: `castParentheses` (test-inventory-type-strip-cast.ts)
//   blanks them in the stripped head text, which needs the original text to
//   see the cast, and flags each.
//
// Whitespace and line breaks are not a class here: the lexer already ignores
// them outside literals. Nothing else is normalized: a call's parentheses,
// operator precedence and a comma that separates arguments, elements or
// properties stay a difference.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import {
  dropRedundantParentheses,
  groupFindings,
} from "./test-inventory-normalize-groups.ts";

export { castParentheses } from "./test-inventory-type-strip-cast.ts";

const CLOSERS = new Set([")", "]", "}"]);
// A comma right after one of these is no trailing comma but an elision (`[,]`,
// `[a,,]`) or a syntax error; either way it is not touched.
const NOT_AFTER = new Set([",", "(", "[", "{"]);

const isPunct = (token: Token | undefined, texts: Set<string>) =>
  token?.kind === "punct" && texts.has(token.text);

/**
 * The tokens without each trailing comma. The code token before a dropped comma
 * is copied with the comma as `trailingComma`; comments are left where they are.
 */
export function dropTrailingCommas(tokens: Token[]): Token[] {
  const code = tokens.filter((token) => token.kind !== "comment");
  const next = new Map<Token, Token | undefined>();
  code.forEach((token, i) => next.set(token, code[i + 1]));
  const result: Token[] = [];
  const lastCode = () => {
    for (let i = result.length - 1; i >= 0; i -= 1) {
      if (result[i]?.kind !== "comment") return i;
    }
    return -1;
  };
  for (const token of tokens) {
    const at = lastCode();
    const before = result[at];
    if (
      token.kind === "punct" &&
      token.text === "," &&
      before &&
      !isPunct(before, NOT_AFTER) &&
      isPunct(next.get(token), CLOSERS)
    ) {
      result[at] = { ...before, trailingComma: token };
      continue;
    }
    result.push(token);
  }
  return result;
}

/** Every normalization the move proof applies to a token stream, in one call. */
export const normalizeTokens = (tokens: Token[]): Token[] =>
  dropRedundantParentheses(dropTrailingCommas(tokens));

/** One advisory per pair of equal tokens where only one side has a trailing comma or redundant parentheses. */
export function formattingFindings(
  base: Token[],
  head: Token[],
  pairs: { base: number; head: number }[],
): Finding[] {
  const findings: Finding[] = groupFindings(base, head, pairs);
  for (const pair of pairs) {
    const was = base[pair.base]?.trailingComma;
    const now = head[pair.head]?.trailingComma;
    if (Boolean(was) === Boolean(now)) continue;
    const comma = (now ?? was) as Token;
    findings.push({
      label: "normalized trailing comma",
      fails: false,
      advisory: true,
      detail: `${comma.file}:${comma.line}: ${now ? "added in the head" : "removed from the head"}`,
      removed: [],
      added: [],
    });
  }
  return findings;
}
