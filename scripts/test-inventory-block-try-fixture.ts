// Fixtures for the `> try > try`, `> try > catch` and `> try > finally` --block
// tests: a function whose one `try` holds one inner `try`/`catch`/`finally`
// (the shape of `runExploreCommand`), with each inner clause moved into a typed
// module of its own, reading its state as `progress.stage` instead of `stage`.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

const OPEN = `export async function runJob(options, log) {
  let stage = "loading";
  const holder = makeHolder();
  try {
    log("start");
    try {
`;
const BODY = `      stage = "running";
      const result = await execute(options, log);
      return await finish(result);
`;
const FAILED = `      log("failed", stage, error);
      throw error;
`;
const DONE = `      log("inner done", stage);
`;
const CATCH = `    } catch (error) {
${FAILED}`;
const FINALLY = `    } finally {
${DONE}    }
`;
const TAIL = `  } finally {
    log("outer done");
  }
}
`;
const IMPORT = (from: string, name: string) =>
  `import { ${name} } from "${from}";\n\n`;

export const BASE = OPEN + BODY + CATCH + FINALLY + TAIL;

const BODY_CALL = "      return await runStep(options, log, holder);\n";
const CATCH_CALL = "      handleFailure(log, holder, error);\n";
const FINALLY_CALL = "      settle(log, holder);\n";

/** The head function with each inner clause either moved (its call) or kept. */
export const head = (moved: ("body" | "catch" | "finally")[] = []) =>
  (moved.includes("body") ? IMPORT("./step.ts", "runStep") : "") +
  (moved.includes("catch") ? IMPORT("./failure.ts", "handleFailure") : "") +
  (moved.includes("finally") ? IMPORT("./settle.ts", "settle") : "") +
  OPEN +
  (moved.includes("body") ? BODY_CALL : BODY) +
  CATCH.replace(FAILED, moved.includes("catch") ? CATCH_CALL : FAILED) +
  FINALLY.replace(DONE, moved.includes("finally") ? FINALLY_CALL : DONE) +
  TAIL;

export const STEP = `export async function runStep(options: Options, log: Log, progress: Progress) {
  progress.stage = "running";
  const result = await execute(options, log);
  return await finish(result);
}
`;
export const FAILURE = `export function handleFailure(log: Log, progress: Progress, error: unknown) {
  log("failed", progress.stage, error);
  throw error;
}
`;
export const SETTLE = `export function settle(log: Log, progress: Progress) {
  log("inner done", progress.stage);
}
`;

export const FILES = {
  "step.ts": STEP,
  "failure.ts": FAILURE,
  "settle.ts": SETTLE,
};

const STAGE = [{ from: "stage", to: "progress.stage" }];

export const BODY_PAIR = pair("cli.mjs", "step.ts", {
  blocks: [
    {
      symbol: "runJob",
      within: "try > try",
      first: 'stage = "running";',
      last: "return await finish(result);",
    },
  ],
  renames: STAGE,
});
export const CATCH_PAIR = pair("cli.mjs", "failure.ts", {
  blocks: [
    {
      symbol: "runJob",
      within: "try > catch",
      first: 'log("failed"',
      last: "throw error;",
    },
  ],
  renames: STAGE,
});
export const FINALLY_PAIR = pair("cli.mjs", "settle.ts", {
  blocks: [
    {
      symbol: "runJob",
      within: "try > finally",
      first: 'log("inner done"',
      last: 'log("inner done"',
    },
  ],
  renames: STAGE,
});
export const ALL_PAIRS = [BODY_PAIR, CATCH_PAIR, FINALLY_PAIR];

/** The base file and the head files, proved with the given pairs. */
export function proveTry(
  t: test.TestContext,
  files: Record<string, string>,
  pairs: PairSpec[],
  options: { base?: string; stripTypes?: boolean } = {},
) {
  const f = fixture(t, { "cli.mjs": options.base ?? BASE });
  f.write(files);
  return prove(f, pairs, [], { stripTypes: options.stripTypes ?? true });
}
