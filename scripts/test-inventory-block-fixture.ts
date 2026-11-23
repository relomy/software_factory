// Fixtures for the block move proof tests: the ticket's loop reproduction and
// a two-statement block for the strict, untyped cases.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";

// The reproduction of the ticket: a loop inside executeRun moves into a typed
// function, and executeRun calls it.
export const LOOP_BASE = `export async function executeRun(options) {
  const label = options.label;
  let total = 0;
  for (const n of options.values) {
    total += n * 2;
  }
  console.log(label, total);
  return total;
}
`;
export const LOOP_HEAD = `import { sumDoubled } from "./sum.ts";

export async function executeRun(options) {
  const label = options.label;
  const total = sumDoubled(options.values);
  console.log(label, total);
  return total;
}
`;
export const SUM_TS = `export function sumDoubled(values: number[]): number {
  let total = 0;
  for (const n of values) {
    total += n * 2;
  }
  return total;
}
`;
export const LOOP_BLOCK = {
  symbol: "executeRun",
  first: "let total = 0;",
  last: "for (const n of options.values)",
};

/** The loop reads `values` where the source function read `options.values`. */
export const LOOP_RENAMES = [{ from: "options.values", to: "values" }];

// Two statements that must stay in order, for the untyped, strict cases.
export const STEPS_BASE = `export async function executeRun(options) {
  const label = options.label;
  const first = prepare(options);
  const second = finish(first);
  console.log(label, second);
  return second;
}
`;
export const STEPS_HEAD = `import { extract } from "./extract.mjs";

export async function executeRun(options) {
  const label = options.label;
  const second = extract(options);
  console.log(label, second);
  return second;
}
`;
export const extractModule = (body: string) =>
  `export function extract(options) {\n${body}  return second;\n}\n`;
export const STEPS_BODY =
  "  const first = prepare(options);\n  const second = finish(first);\n";
export const STEPS_BLOCK = {
  symbol: "executeRun",
  first: "const first = prepare(options);",
  last: "const second = finish(first);",
};

export function steps(t: test.TestContext, module: string, head = STEPS_HEAD) {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({ "cli.mjs": head, "extract.mjs": module });
  return prove(f, [pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] })]);
}
