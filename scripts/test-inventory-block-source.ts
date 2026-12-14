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
  clauseList,
  clauseOf,
  frameOf,
  isDeep,
  isTry,
  keepsReturn,
  type Within,
} from "./test-inventory-block-nested.ts";
import { bodiesOf } from "./test-inventory-block-bodies.ts";
import type { Block } from "./test-inventory-block.ts";
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

/** Settles a base file's remainder with the blocks taken out of its functions. */
export function proveSource(
  compared: MoveComparison,
  blocks: Block[],
  head: ParsedSource,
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
  outer?: Statement;
  within?: Within;
};

function scopesOf(blocks: Block[]): Scope[] {
  const groups = Map.groupBy(blocks, (block) =>
    block.container ? `${block.spec.within}` : "",
  );
  return [...groups.values()].flatMap((group) => {
    const [first] = group;
    return first
      ? [
          {
            blocks: group,
            list: first.list,
            container: first.container,
            outer: first.outer,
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
  const heads = bodiesOf(head);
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
    // frame, the tokens outside the nested lists, on both sides.
    // The head holds as many `try` statements as the source did, and the same
    // one of them is open to the blocks.
    const tries = now.inner.filter(isTry);
    const headTry = tries[mine.find((b) => b.at !== undefined)?.at ?? 0];
    const unmatched = (scope: Scope) =>
      findings.push(
        failing(
          "changed",
          (scope.outer ?? scope.container)?.tokens ?? [],
          tries.flatMap((statement) => statement.tokens),
        ),
      );
    if (
      nested.length > 0 &&
      (tries.length !== inner.filter(isTry).length || !headTry)
    ) {
      nested.forEach(unmatched);
      continue;
    }
    const lists: { scope: Scope; into: Statement[]; holder?: Statement }[] = [];
    for (const scope of nested) {
      const found = headList(headTry, scope, head.text);
      if (found) lists.push({ scope, ...found });
      else unmatched(scope);
    }
    const source = inner.map((statement) => statement.tokens);
    const headView = now.inner.map((statement) => statement.tokens);
    // The clauses of the `try` that hold a nested block are open to it; the
    // rest of the statement is its frame, on both sides.
    const first = lists[0]?.scope;
    const container = first?.outer ?? first?.container;
    if (container && headTry) {
      const at = inner.findIndex((s) => s.code[0] === container.code[0]);
      source[at] = frameOf(
        container,
        lists.flatMap(({ scope }) => scope.list),
      );
      headView[now.inner.indexOf(headTry)] = frameOf(
        headTry,
        lists.flatMap(({ into }) => into),
      );
    }
    const top = scopes.find((scope) => !scope.container);
    findings.push(
      ...compareList(top?.blocks ?? [], inner, source, now.inner, headView),
    );
    // The `try` inside the function's `try` that holds a deeper block stands in
    // that body's list as its frame too.
    const deeper = lists.filter(({ scope }) => scope.outer);
    const held = deeper[0]?.scope.container;
    const holder = deeper[0]?.holder;
    for (const { scope, into } of lists) {
      const views = scope.list.map((s) => s.tokens);
      const headViews = into.map((s) => s.tokens);
      if (scope.within === "try" && held && holder) {
        views[scope.list.findIndex((s) => s.code[0] === held.code[0])] =
          frameOf(
            held,
            deeper.flatMap((d) => d.scope.list),
          );
        headViews[into.findIndex((s) => s.code[0] === holder.code[0])] =
          frameOf(
            holder,
            deeper.flatMap((d) => d.into),
          );
      }
      findings.push(
        ...compareList(scope.blocks, scope.list, views, into, headViews),
      );
    }
  }
  return { findings, inside };
}

/** The head's statement list for a nested scope, and the `try` it belongs to for a deep one. */
function headList(
  headTry: Statement | undefined,
  scope: Scope,
  text: string,
): { into: Statement[]; holder?: Statement } | undefined {
  if (!headTry || !scope.within) return undefined;
  const clause = clauseOf(scope.within);
  if (!isDeep(scope.within)) {
    return { into: clauseList(headTry, text, clause) };
  }
  const holders = clauseList(headTry, text, "try").filter(isTry);
  const [holder] = holders;
  return holders.length === 1 && holder
    ? { into: clauseList(holder, text, clause), holder }
    : undefined;
}

/** One statement list of the source against the head's, each block's slot holding its call. */
function compareList(
  blocks: Block[],
  list: Statement[],
  source: Token[][],
  head: Statement[],
  headTokens: Token[][],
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
          : missing(block, statement),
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
