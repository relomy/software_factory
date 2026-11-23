// The block against the head function that now holds it. Its statements must
// all be there, in order and unchanged except for the substitutions the author
// declared; around them the function may add only its signature, a
// destructuring of its parameters before and a `return` after. A difference
// fails with or without --strip-types: a type strip must not turn a dropped or
// changed statement into an advisory.
import {
  align,
  difference,
  failing,
  keyOf,
  plain,
  settle,
  tolerated,
  type Alignment,
  type Comparison,
  type Settled,
} from "./test-inventory-block-align.ts";
import {
  functionsOf,
  type Block,
  type FunctionBody,
  type Substitution,
} from "./test-inventory-block.ts";
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

type Rule = { from: string[]; to: Token[] };
const words = (text: string) =>
  lex(text, "rename").filter((token) => token.kind !== "comment");

// A statement's tokens after the declared substitutions; a substituted token
// stands at the line of the token it replaces.
function substitute(
  statement: Statement,
  rules: Rule[],
  used: Set<number>
): Token[] {
  const { tokens } = statement;
  const result: Token[] = [];
  for (let i = 0; i < tokens.length;) {
    const hit = rules.findIndex((rule) =>
      rule.from.every((key, j) => tokens[i + j]?.key === key)
    );
    const rule = rules[hit];
    const at = tokens[i] as Token;
    if (rule) {
      used.add(hit);
      const { file, start, end, line, endLine } = at;
      result.push(
        ...rule.to.map((token) => ({
          ...token,
          file,
          start,
          end,
          line,
          endLine,
        }))
      );
      i += rule.from.length;
    } else {
      result.push(at);
      i += 1;
    }
  }
  return result;
}

// `const { a, b } = options;`: what a function may do with its parameter first.
function destructures({ code }: Statement): boolean {
  if (!["const", "let", "var"].includes(code[0]?.text ?? "")) return false;
  if (!["{", "["].includes(code[1]?.text ?? "")) return false;
  let depth = 0;
  for (const [i, token] of code.entries()) {
    if (i < 1) continue;
    if (["{", "[", "("].includes(token.text)) depth += 1;
    if (["}", "]", ")"].includes(token.text)) depth -= 1;
    if (depth === 0) {
      const rest = code.slice(i + 1);
      return (
        rest[0]?.text === "=" &&
        rest[1]?.kind === "word" &&
        (rest.length === 2 || (rest.length === 3 && rest[2]?.text === ";"))
      );
    }
  }
  return false;
}

const returns = ({ code }: Statement) => code[0]?.text === "return";

/** Settles a pair's comparison with its blocks; sets each block's callee. */
export function proveExtraction(
  compared: MoveComparison,
  blocks: Block[],
  substitutions: Substitution[],
  head: ParsedSource
): Settled {
  return settle(compared, compareExtraction(blocks, substitutions, head));
}

/** The block against the head function that holds it; sets each block's callee. */
export function compareExtraction(
  blocks: Block[],
  substitutions: Substitution[],
  head: ParsedSource
): Comparison {
  const rules = substitutions.map((s) => ({
    from: words(s.from).map((token) => token.key),
    to: words(s.to),
  }));
  const used = new Set<number>();
  const findings: Finding[] = [];
  const inside = new Set<Token>();
  for (const block of blocks) {
    block.tokens.forEach((token) => inside.add(token));
    const wanted = block.statements.map((s) => substitute(s, rules, used));
    const candidates = functionsOf(head).flatMap((fn) => {
      const plan = align(
        wanted.map((tokens) => keyOf(tokens.map((token) => token.key))),
        fn.inner.map(plain)
      );
      return plan && plan.equal.length > 0 ? [{ fn, plan }] : [];
    });
    candidates.sort((a, b) => b.plan.equal.length - a.plan.equal.length);
    const found = candidates[0];
    if (!found) {
      findings.push(failing("removed", block.tokens, []));
      continue;
    }
    block.callee = found.fn.name;
    found.fn.declaration.tokens.forEach((token) => inside.add(token));
    findings.push(...extraction(wanted, found.fn, found.plan));
  }
  rules.forEach((_, i) => {
    if (!used.has(i)) {
      throw new Error(
        `--rename ${substitutions[i]?.from} matches nothing in the block`
      );
    }
  });
  return { findings, inside };
}

function extraction(
  wanted: Token[][],
  fn: FunctionBody,
  plan: Alignment
): Finding[] {
  const findings: Finding[] = [];
  const wrapper: Token[] = [];
  const first = Math.min(...plan.equal);
  const last = Math.max(...plan.equal);
  const tokens = fn.inner.map((s) => s.tokens);
  for (const group of plan.groups) {
    // The wrapper statements are set aside first, so a changed statement next
    // to the `return` is still narrowed to the tokens that differ.
    const added = group.added.filter((at) => {
      const statement = fn.inner[at] as Statement;
      const final = at > last && at === fn.inner.length - 1;
      const allowed =
        (at < first && destructures(statement)) ||
        (final && returns(statement));
      if (allowed) wrapper.push(...statement.tokens);
      return !allowed;
    });
    if (group.removed.length > 0) {
      findings.push(difference({ ...group, added }, wanted, tokens));
    } else {
      for (const at of added) {
        findings.push(failing("added", [], tokens[at] ?? []));
      }
    }
  }
  const body = new Set(fn.inner.flatMap((s) => s.tokens));
  const frame = fn.declaration.tokens.filter((token) => !body.has(token));
  return [
    tolerated("added extraction code", frame),
    ...(wrapper.length > 0
      ? [tolerated("added extraction code", wrapper)]
      : []),
    ...findings,
  ];
}
