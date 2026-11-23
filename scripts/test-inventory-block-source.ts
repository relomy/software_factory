// The source function against what it was without the block. The block's place
// holds exactly one statement that calls the extracted function; every other
// statement and the function's own signature are unchanged. A difference fails
// with or without --strip-types.
import {
  align,
  difference,
  failing,
  keyOf,
  plain,
  settle,
  tolerated,
  type Comparison,
  type Settled,
} from "./test-inventory-block-align.ts";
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

function calls({ code }: Statement, callee: string | undefined): boolean {
  return code.some(
    (token, i) =>
      callee !== undefined &&
      token.kind === "word" &&
      token.text === callee &&
      code[i + 1]?.text === "(" &&
      code[i - 1]?.text !== "."
  );
}

const missing = (block: Block, replacement?: Statement): Finding => ({
  label: "block without call site",
  fails: true,
  detail: block.spec.symbol,
  removed: block.tokens.slice(0, 1),
  added: replacement?.tokens ?? [],
});

/** Each source function against its head self, with a call site for every block. */
export function compareSource(blocks: Block[], head: ParsedSource): Comparison {
  const findings: Finding[] = [];
  const inside = new Set<Token>();
  const heads = functionsOf(head);
  for (const symbol of new Set(blocks.map((b) => b.spec.symbol))) {
    const mine = blocks
      .filter((b) => b.spec.symbol === symbol)
      .sort((a, b) => a.start - b.start);
    const { declaration, inner } = mine[0] as Block;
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
    const key = (tokens: Token[]) => keyOf(tokens.map((t) => t.key));
    if (key(before) !== key(after)) {
      findings.push(failing("changed", before, after));
    }
    // Selections can group the same body independently, even across pairs.
    const taken = new Set<number>();
    for (const { start, end } of mine) {
      for (let index = start; index <= end; index += 1) taken.add(index);
    }
    const outside = inner.filter((_, index) => !taken.has(index));
    const slots = new Map<number, Block[]>();
    for (const block of mine) {
      const at = inner
        .slice(0, block.start)
        .filter((_, index) => !taken.has(index));
      slots.set(at.length, [...(slots.get(at.length) ?? []), block]);
    }
    const plan = align(outside.map(plain), now.inner.map(plain));
    if (!plan) {
      findings.push(
        failing(
          "changed",
          outside.flatMap((s) => s.tokens),
          now.inner.flatMap((s) => s.tokens)
        )
      );
      continue;
    }
    const open = new Set(slots.keys());
    for (const group of plan.groups) {
      const here = group.removed.length === 0 ? slots.get(group.at) : undefined;
      if (!here) {
        findings.push(
          difference(
            group,
            outside.map((s) => s.tokens),
            now.inner.map((s) => s.tokens)
          )
        );
        continue;
      }
      open.delete(group.at);
      here.forEach((block, i) => {
        const statement = now.inner[group.added[i] as number];
        findings.push(
          statement && calls(statement, block.callee)
            ? tolerated("added call site", statement.tokens)
            : missing(block, statement)
        );
      });
      for (const at of group.added.slice(here.length)) {
        findings.push(failing("added", [], now.inner[at]?.tokens ?? []));
      }
    }
    for (const at of open) {
      for (const block of slots.get(at) ?? []) findings.push(missing(block));
    }
  }
  return { findings, inside };
}
