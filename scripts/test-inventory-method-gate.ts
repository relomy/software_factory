// Under `--strip-types` the differences of a pair are advisory, but a moved
// class method or constructor is a gate: a difference whose tokens lie inside
// the method at base or inside its function at head (a changed, dropped,
// inserted or reordered statement, or a changed parameter list) fails, with or
// without the flag. What the stripper erases leaves no tokens to differ, and
// what the docs tolerate (a comment, an added `export`, an import, a declared
// rename, a normalized trailing comma, the erased `!`, `satisfies` and cast
// parentheses) is not a failing finding in the body, so it stays advisory.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { Method } from "./test-inventory-method.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";
import { commentOnly } from "./test-inventory-type-strip.ts";

/** A stretch of one file, as offsets of its text. */
export type Span = { file: string; start: number; end: number };

export const spanOf = (tokens: Token[]): Span | undefined => {
  const first = tokens[0];
  const last = tokens.at(-1);
  return first && last
    ? { file: first.file, start: first.start, end: last.end }
    : undefined;
};

const lies = (token: Token, spans: Span[]): boolean =>
  spans.some(
    (span) =>
      token.file === span.file &&
      token.start >= span.start &&
      token.end <= span.end,
  );

/** The spans of the moved methods at base, and of the functions they became at head. */
function movedSpans(methods: Method[], head?: ParsedSource): Span[] {
  return methods.flatMap((method) => {
    const declaration = head?.statements.find((statement) =>
      statement.symbols.includes(method.head),
    );
    return [spanOf(method.tokens), spanOf(declaration?.code ?? [])].flatMap(
      (span) => (span ? [span] : []),
    );
  });
}

/**
 * The failing findings of a pair that touch a moved method or its head
 * function: these stay failures under `--strip-types`. A difference made only
 * of comments is not one.
 */
export function bodyGates(
  result: MoveComparison,
  methods: Method[],
  head?: ParsedSource,
): Finding[] {
  return failingInside(result, movedSpans(methods, head));
}

/**
 * The failing findings of `result` with a token in one of the spans, by file
 * and offset, so renamed and added tokens placed where they stand count. A
 * difference made only of comments is not one.
 */
export function failingInside(
  result: MoveComparison,
  inside: Span[],
): Finding[] {
  return result.findings.filter(
    (finding) =>
      finding.fails &&
      !commentOnly(finding) &&
      [...finding.removed, ...finding.added].some((token) =>
        lies(token, inside),
      ),
  );
}
