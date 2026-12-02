// How a pair is named in the proof output: the base file and what it selects.
import type { BlockSpec } from "./test-inventory-block.ts";
import { spelling } from "./test-inventory-block-nested.ts";

type Labelled = {
  base: string;
  symbols: string[];
  tests: string[];
  blocks: BlockSpec[];
};

export function labelOf(pair: Labelled): string {
  const blocks = pair.blocks.map((block) => {
    const ends =
      block.last === block.first
        ? block.first
        : `${block.first} .. ${block.last}`;
    const path = block.within
      ? ` > ${spelling(block.within, block.index)}`
      : "";
    return `block ${block.symbol}${path}: ${ends}`;
  });
  const parts = [
    ...blocks,
    pair.symbols.length > 0 ? `symbols ${pair.symbols.join(", ")}` : "",
    pair.tests.length > 0
      ? `tests ${pair.tests.map((t) => JSON.stringify(t)).join(", ")}`
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? `${pair.base} (${parts.join("; ")})` : pair.base;
}
