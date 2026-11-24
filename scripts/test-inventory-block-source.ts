// The source function against what it was without the block. The block's place
// holds exactly one statement that calls the extracted function; every other
// statement and the function's own signature are unchanged. A block taken from
// inside a `try` is compared in that list, and the rest of the `try` (its
// frame, with the `catch` and `finally` clauses) must be unchanged. A difference
// fails with or without --strip-types.
import {
  align,
  difference,
  failing,
  keyOf,
  settle,
  tolerated,
  type Comparison,
  type Settled,
} from "./test-inventory-block-align.ts";
import { calls } from "./test-inventory-block-call-site.ts";
import {
  frameOf,
  type Clause,
  isTry,
  keepsReturn,
  clauseList,
} from "./test-inventory-block-nested.ts";
import { functionsOf, type Block } from "./test-inventory-block.ts";
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

/** Settles a base file's remainder with the blocks taken out of its functions. */
export function proveSource(
  compared: MoveComparison,
  blocks: Block[],
  head: ParsedSource
): Settled {
  return settle(compared, compareSource(blocks, head));
}

const missing = (block: Block, replacement?: Statement): Finding => ({
  label: "block without call site",
  fails: true,
  detail: block.spec.symbol,
  removed: block.tokens.slice(0, 1),
  added: replacement?.tokens ?? [],
});

const keys = (tokens: Token[]) => keyOf(tokens.map((t) => t.key));

/** The blocks taken from one statement list: a function body, or a clause of its `try`. */
type Scope = {
  blocks: Block[];
  list: Statement[];
  container?: Statement;
  within?: Clause;
};

function scopesOf(blocks: Block[]): Scope[] {
  const groups = Map.groupBy(blocks, (block) =>
    block.container ? `${block.spec.within}` : ""
  );
  return [...groups.values()].flatMap((group) => {
    const [first] = group;
    return first
      ? [
          {
            blocks: group,
            list: first.list,
            container: first.container,
            within: first.spec.within,
          },
        ]
      : [];
  });
}

/** Each source function against its head self, with a call site for every block. */
export function compareSource(blocks: Block[], head: ParsedSource): Comparison {
  const findings: Finding[] = [];
  const inside = new Set<Token>();
  const heads = functionsOf(head);
  for (const symbol of new Set(blocks.map((b) => b.spec.symbol))) {
    const mine = blocks.filter((b) => b.spec.symbol === symbol);
    const [selected] = mine;
    if (!selected) continue;
    const { declaration, inner } = selected;
    declaration.tokens.forEach((token) => inside.add(token));
    const now = heads.find((f) => f.name === symbol);
    if (!now) {
      findings.push(failing("removed", declaration.tokens, []));
      continue;
    }
    now.declaration.tokens.forEach((token) => inside.add(token));
    const frame = (fn: Statement, body: Statement[]) => {
      const bodyTokens = new Set(body.flatMap((s) => s.tokens));
      return fn.tokens.filter((t) => !bodyTokens.has(t) && t.role !== "export");
    };
    const before = frame(declaration, inner);
    const after = frame(now.declaration, now.inner);
    if (keys(before) !== keys(after)) {
      findings.push(failing("changed", before, after));
    }
    const scopes = scopesOf(mine);
    const nested = scopes.filter((scope) => scope.container);
    // A `try` that holds a nested block stands in its function's list as its
    // frame, the tokens outside the nested list, on both sides.
    const tries = now.inner.filter(isTry);
    const headTry = tries[0];
    if (nested.length > 0 && (tries.length !== 1 || !headTry)) {
      findings.push(
        failing(
          "changed",
          nested.flatMap((scope) => scope.container?.tokens ?? []),
          tries.flatMap((statement) => statement.tokens)
        )
      );
      continue;
    }
    const source = inner.map((statement) => statement.tokens);
    const headView = now.inner.map((statement) => statement.tokens);
    const lists: { scope: Scope; into: Statement[] }[] = [];
    for (const scope of nested) {
      const { container } = scope;
      if (!container || !headTry) continue;
      lists.push({
        scope,
        into: clauseList(headTry, head.text, scope.within),
      });
    }
    // The clauses of the `try` that hold a nested block are open to it; the
    // rest of the statement is its frame, on both sides.
    const container = lists[0]?.scope.container;
    if (container && headTry) {
      const at = inner.findIndex((s) => s.code[0] === container.code[0]);
      source[at] = frameOf(
        container,
        lists.flatMap(({ scope }) => scope.list)
      );
      headView[now.inner.indexOf(headTry)] = frameOf(
        headTry,
        lists.flatMap(({ into }) => into)
      );
    }
    const top = scopes.find((scope) => !scope.container);
    findings.push(
      ...compareList(top?.blocks ?? [], inner, source, now.inner, headView)
    );
    for (const { scope, into } of lists) {
      findings.push(
        ...compareList(
          scope.blocks,
          scope.list,
          scope.list.map((s) => s.tokens),
          into,
          into.map((s) => s.tokens)
        )
      );
    }
  }
  return { findings, inside };
}

/** One statement list of the source against the head's, each block's slot holding its call. */
function compareList(
  blocks: Block[],
  list: Statement[],
  source: Token[][],
  head: Statement[],
  headTokens: Token[][]
): Finding[] {
  const findings: Finding[] = [];
  const mine = blocks.toSorted((a, b) => a.start - b.start);
  // Selections can group the same body independently, even across pairs.
  const taken = new Set<number>();
  for (const { start, end } of mine) {
    for (let index = start; index <= end; index += 1) taken.add(index);
  }
  const outside = source.filter((_, index) => !taken.has(index));
  const slots = new Map<number, Block[]>();
  for (const block of mine) {
    const at = list
      .slice(0, block.start)
      .filter((_, index) => !taken.has(index));
    slots.set(at.length, [...(slots.get(at.length) ?? []), block]);
  }
  const plan = align(outside.map(keys), headTokens.map(keys));
  if (!plan) return [failing("changed", outside.flat(), headTokens.flat())];
  const open = new Set(slots.keys());
  for (const group of plan.groups) {
    const here = group.removed.length === 0 ? slots.get(group.at) : undefined;
    if (!here) {
      findings.push(difference(group, outside, headTokens));
      continue;
    }
    open.delete(group.at);
    here.forEach((block, i) => {
      const statement = head[group.added[i] as number];
      findings.push(
        statement &&
          calls(statement, block.callee) &&
          keepsReturn(block, statement)
          ? tolerated("added call site", statement.tokens)
          : missing(block, statement)
      );
    });
    for (const at of group.added.slice(here.length)) {
      findings.push(failing("added", [], head[at]?.tokens ?? []));
    }
  }
  for (const at of open) {
    for (const block of slots.get(at) ?? []) findings.push(missing(block));
  }
  return findings;
}
