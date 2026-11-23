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
import { type Token } from "./test-inventory-lexer.ts";
import {
  appliedRenames,
  compileRules,
  substitute,
} from "./test-inventory-block-rename.ts";
import {
  destructures,
  parameters,
  returns,
  unsafeDefaults,
} from "./test-inventory-block-wrapper.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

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
  const rules = compileRules(substitutions, blocks);
  const findings: Finding[] = [];
  const inside = new Set<Token>();
  for (const block of blocks) {
    block.tokens.forEach((token) => inside.add(token));
    const wanted = block.statements.map((s) => substitute(s, rules));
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
  return { findings: [...appliedRenames(rules), ...findings], inside };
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
  const params = parameters(fn.declaration);
  for (const group of plan.groups) {
    // The wrapper statements are set aside first, so a changed statement next
    // to the `return` is still narrowed to the tokens that differ.
    const added = group.added.filter((at) => {
      const statement = fn.inner[at] as Statement;
      const final = at > last && at === fn.inner.length - 1;
      const allowed =
        (at < first && destructures(statement, params)) ||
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
    ...unsafeDefaults(fn.declaration).map((run) => failing("added", [], run)),
    ...(wrapper.length > 0
      ? [tolerated("added extraction code", wrapper)]
      : []),
    ...findings,
  ];
}
