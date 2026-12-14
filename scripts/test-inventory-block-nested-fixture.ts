// Fixtures for the nested --block tests: a function whose body is one
// try/catch/finally (the shape of `runTask`), with a run of closures moved
// verbatim into a factory in a new typed module.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

const TAIL = `  } catch (error) {
    log("failed", error);
    throw error;
  } finally {
    log("done", label);
  }
}
`;
const CLOSURES = `    const recordStart = (name) => {
      log("start", name);
    };
    const recordStop = (name) => {
      if (name === label) log("stop", name);
    };
`;
const RUN = `    const result = await execute(options, recordStart, recordStop);
    return await finish(result);
`;
const OPEN = `export async function runTask(options, log) {
  const label = options.label;
  try {
`;
const IMPORT = (from: string, name: string) =>
  `import { ${name} } from "${from}";\n\n`;

export const BASE = OPEN + CLOSURES + RUN + TAIL;
export const FACTORY = IMPORT("./recorders.ts", "makeRecorders");
export const CALL =
  "    const { recordStart, recordStop } = makeRecorders(log, label);\n";
export const HEAD = FACTORY + OPEN + CALL + RUN + TAIL;
export const MODULE = `export function makeRecorders(log: Log, label: string) {
${CLOSURES.replace(/^ {2}/gm, "")}  return { recordStart, recordStop };
}
`;
export const BLOCK = {
  symbol: "runTask",
  within: "try" as const,
  first: "const recordStart =",
  last: "const recordStop =",
};

// The same function with the run of statements, ending in `return await`,
// moved into a function of its own.
export const STEP_BASE = BASE;
export const STEP_HEAD = IMPORT("./step.ts", "runStep");
export const STEP_MODULE = `export async function runStep(options: Options, recordStart: Record, recordStop: Record) {
  const result = await execute(options, recordStart, recordStop);
  return await finish(result);
}
`;
export const STEP_BLOCK = {
  ...BLOCK,
  first: "const result =",
  last: "return await finish(result);",
};
export const STEP_CALL =
  "    return await runStep(options, recordStart, recordStop);\n";
export const stepHead = (call: string) =>
  STEP_HEAD + OPEN + CLOSURES + call + TAIL;

export type Files = Record<string, string>;

/** The base file and the head files, proved with the given pairs. */
export function nested(
  t: test.TestContext,
  head: Files,
  pairs: PairSpec[],
  options: { base?: string; stripTypes?: boolean } = {},
) {
  const f = fixture(t, { "cli.mjs": options.base ?? BASE });
  f.write(head);
  return prove(f, pairs, [], { stripTypes: options.stripTypes ?? true });
}

export const factoryPair = (block = BLOCK) =>
  pair("cli.mjs", "recorders.ts", { blocks: [block] });
