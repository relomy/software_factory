// How a pair is named in the proof output: the base file and what it selects.
import type { BlockSpec } from "./test-inventory-block.ts";
import { spelling } from "./test-inventory-block-nested.ts";

type Labelled = {
  base: string;
  symbols: string[];
  tests: string[];
  blocks: BlockSpec[];
  /** Also listed in `symbols`, which carries them to the selection. */
  dropMethods?: string[];
};

/** A block as the command line writes it: `block <function> > <path>: <first> .. <last>`. */
export function blockLabel(block: BlockSpec): string {
  const ends =
    block.last === block.first
      ? block.first
      : `${block.first} .. ${block.last}`;
  const path = block.within ? ` > ${spelling(block.within, block.index)}` : "";
  return `block ${block.symbol}${path}: ${ends}`;
}

export function labelOf(pair: Labelled): string {
  const dropped = pair.dropMethods ?? [];
  const symbols = [...pair.symbols];
  for (const name of dropped) {
    const at = symbols.indexOf(name);
    if (at >= 0) symbols.splice(at, 1);
  }
  const parts = [
    ...pair.blocks.map(blockLabel),
    symbols.length > 0 ? `symbols ${symbols.join(", ")}` : "",
    dropped.length > 0 ? `moved and deleted ${dropped.join(", ")}` : "",
    pair.tests.length > 0
      ? `tests ${pair.tests.map((t) => JSON.stringify(t)).join(", ")}`
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? `${pair.base} (${parts.join("; ")})` : pair.base;
}
