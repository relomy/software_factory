// What `--rename this=<to>` cannot make safe, for a method moved whole and for a
// block moved out of a method: a function has no `this`, so a `this` left in the
// moved code reads another object than it did, and in a nested `function` or
// `class` the rename would read an inner `this` as the outer one.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";

/** Whether `tokens[at]` is the keyword `this`, not a property named so. */
export const isThis = (tokens: Token[], at: number): boolean =>
  tokens[at]?.text === "this" &&
  tokens[at]?.kind === "word" &&
  tokens[at - 1]?.text !== ".";

/** Whether the code reads `this` where an inner `function` or `class` could rebind it. */
export function readsThisInNestedScope(tokens: Token[]): boolean {
  const nested = tokens.some(
    (token, i) =>
      ["function", "class"].includes(token.text) &&
      token.kind === "word" &&
      tokens[i - 1]?.text !== ".",
  );
  return nested && tokens.some((_, i) => isThis(tokens, i));
}

/**
 * The failing findings for code moved with its renames applied. `name` is what
 * the author selected and `anchor` the token the finding points at.
 */
export function thisGuards(
  name: string,
  kind: "method" | "block",
  anchor: Token,
  source: Token[],
  moved: Token[],
): Finding[] {
  const guard = (label: string, detail: string): Finding => ({
    label,
    fails: true,
    detail: `${name}: ${detail}`,
    removed: [anchor],
    added: [],
  });
  if (moved.some((_, i) => isThis(moved, i))) {
    return [
      guard(
        `this left in a moved ${kind}`,
        "a function has no `this`; declare --rename this=<leading parameter>",
      ),
    ];
  }
  return readsThisInNestedScope(source)
    ? [
        guard(
          "this in a nested function or class",
          "the rename reads `this` of an inner function as the outer one; review and move by hand",
        ),
      ]
    : [];
}
