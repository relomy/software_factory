// What each pair of a head file accounts for. A head file may hold the moves of
// several selection pairs (whole functions by `--symbol`, extracted functions by
// `--block`); a pair compares its own part, so the head statements another pair
// of the same head file claims are not its additions. A statement no pair claims
// still is, and a statement two pairs claim is refused: one of them is wrong.
// A pair into a file that exists at base (--into-existing) answers for its own
// statements only; the rest is the file's own code, which its destination pair
// compares with itself at base.
import type { Token } from "./test-inventory-lexer.ts";
import { headName } from "./test-inventory-method.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { isSelection } from "./test-inventory-selection.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

export type HeadPair = {
  pair: PairSpec;
  head: ParsedSource;
  /** The head functions that hold the pair's blocks. */
  homes: Statement[];
};

/** For each pair, the head tokens that another pair of its head file claims. */
export function claimedByOthers(pairs: HeadPair[]): Set<Token>[] {
  const claims = pairs.map(claimsOf);
  const owners = new Map<Statement, number[]>();
  claims.forEach((statements, index) => {
    for (const statement of statements) {
      owners.set(statement, [...(owners.get(statement) ?? []), index]);
    }
  });
  for (const [statement, indexes] of owners) {
    if (indexes.length < 2) continue;
    const { head } = pairs[indexes[0] as number] as HeadPair;
    const name = statement.symbols[0] ?? statement.titles[0] ?? "a statement";
    throw new Error(
      `${head.file} declares ${name}, claimed by pairs ${indexes
        .map((index) => index + 1)
        .join(" and ")}: each declaration of a head file belongs to one pair`,
    );
  }
  return pairs.map((mine, index) => {
    if (mine.pair.intoExisting && isSelection(mine.pair)) {
      // A pair into an existing file answers for its own statements only.
      const own = new Set(claims[index]?.flatMap((s) => s.tokens));
      const { statements, trailing } = mine.head;
      return new Set(
        [...statements.flatMap((s) => s.tokens), ...trailing].filter(
          (token) => !own.has(token),
        ),
      );
    }
    const theirs = new Set<Token>();
    claims.forEach((statements, other) => {
      if (other === index || pairs[other]?.pair.head !== mine.pair.head) return;
      for (const statement of statements) {
        statement.tokens.forEach((token) => theirs.add(token));
      }
    });
    return theirs;
  });
}

function claimsOf({ pair, head, homes }: HeadPair): Statement[] {
  if (!isSelection(pair)) return [];
  // A method moved as `Class.name` is the head function `name`.
  const symbols = pair.symbols.map(headName);
  const named = head.statements.filter(
    (s) =>
      s.symbols.some((name) => symbols.includes(name)) ||
      s.titles.some((title) => pair.tests.includes(title)),
  );
  return [...new Set([...named, ...homes])];
}
