// The substitutions an author declares for a block (`--rename <from>=<to>`): the
// block reads `to` where the source function read `from`. A rename may not be a
// way to hide a change, so it is narrow: `to` may not already occur in the
// block (as a name, not a property: it would alias two names), an undotted `from` is a binding or a
// reference and never a property name or an object key, a dotted `from` is a
// whole member-expression path, and every rename applied is listed with its
// count.
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import type { Block, Substitution } from "./test-inventory-block.ts";
import type { Statement } from "./test-inventory-source.ts";

export type Rules = {
  rules: { from: string[]; to: Token[] }[];
  substitutions: Substitution[];
  /** How many times each rule matched, over every block compared. */
  counts: number[];
};

const words = (text: string) =>
  lex(text, "rename").filter((token) => token.kind !== "comment");
const keysOf = (tokens: Token[]) => tokens.map((token) => token.key);

// The opener each token sits directly inside, to tell an object key from a name.
function openers(tokens: Token[]): (string | undefined)[] {
  const stack: string[] = [];
  return tokens.map((token) => {
    const inside = stack.at(-1);
    if (token.kind === "punct") {
      if (["{", "(", "["].includes(token.text)) stack.push(token.text);
      else if (["}", ")", "]"].includes(token.text)) stack.pop();
    }
    return inside;
  });
}

function matches(
  tokens: Token[],
  inside: (string | undefined)[],
  at: number,
  from: string[]
): boolean {
  if (!from.every((key, j) => tokens[at + j]?.key === key)) return false;
  const [before, after] = [
    tokens[at - 1]?.text,
    tokens[at + from.length]?.text,
  ];
  // Not the tail of a longer path, and not a property name.
  if (before === "." || before === "?.") return false;
  const key =
    inside[at] === "{" &&
    (before === "{" || before === ",") &&
    [":", ",", "}"].includes(after ?? "");
  return from.length > 1 || !key;
}

export function compileRules(
  substitutions: Substitution[],
  blocks: Block[]
): Rules {
  const rules = substitutions.map(({ from, to }) => {
    const target = words(to);
    const taken = blocks
      .flatMap((block) => block.statements)
      .some(({ tokens }) => {
        const inside = openers(tokens);
        return tokens.some((_, i) =>
          matches(tokens, inside, i, keysOf(target))
        );
      });
    if (taken) {
      throw new Error(
        `--rename ${from}=${to}: ${to} already occurs in the block`
      );
    }
    return { from: keysOf(words(from)), to: target };
  });
  return { rules, substitutions, counts: rules.map(() => 0) };
}

/** A statement's tokens after the substitutions, standing at the lines they replace. */
export function substitute(statement: Statement, rules: Rules): Token[] {
  const { tokens } = statement;
  const inside = openers(tokens);
  const result: Token[] = [];
  for (let i = 0; i < tokens.length;) {
    const hit = rules.rules.findIndex((rule) =>
      matches(tokens, inside, i, rule.from)
    );
    const rule = rules.rules[hit];
    const at = tokens[i] as Token;
    if (!rule) {
      result.push(at);
      i += 1;
      continue;
    }
    rules.counts[hit] = (rules.counts[hit] ?? 0) + 1;
    const { file, start, end, line, endLine } = at;
    result.push(
      ...rule.to.map((token) => ({ ...token, file, start, end, line, endLine }))
    );
    i += rule.from.length;
  }
  return result;
}

/** Every rename applied, for the reviewer; a rename that matched nothing is an error. */
export function appliedRenames(rules: Rules): Finding[] {
  return rules.substitutions.map(({ from, to }, i) => {
    const count = rules.counts[i] ?? 0;
    if (count === 0) {
      throw new Error(`--rename ${from} matches nothing in the block`);
    }
    return {
      label: "applied rename",
      fails: false,
      detail: `${from} -> ${to} (${count} occurrence${count === 1 ? "" : "s"})`,
      removed: [],
      added: [],
    };
  });
}
