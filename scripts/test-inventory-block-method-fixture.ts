// Fixtures for the `--block "<Class>.<method>: ..."` tests: a class whose
// `runPhase` method holds one `try`/`catch`/`finally` (the shape of
// `SandcastlePhaseRunner.runAgentPhase`), with each part moved into a function
// of a module of its own that reads `runner` where the method read `this`.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

export type Part = "body" | "try" | "catch" | "finally";

const OPEN = `export class Runner {
  constructor(name) {
    this.name = name;
  }

  async runPhase(options, context) {
    const label = this.name;
`;
const LOCALS = `    let result;
    let output;
    let finalEvidence;
`;
const TRY_OPEN = "    try {\n";
const TRY = "      result = await this.invoke(options);\n";
const REST = `      output = result.output;
      finalEvidence = await this.capture(result);
`;
const CATCH_OPEN = "    } catch (error) {\n";
const CATCH = `      output ??= result?.output;
      finalEvidence ??= await this.capture(error);
      context.log(error, output, finalEvidence);
`;
const THROW = "      throw error;\n";
const FINALLY_OPEN = "    } finally {\n";
const FINALLY = "      await this.release(label);\n";
const CLOSE = `    }
    return { output, finalEvidence };
  }

  invoke(options) {
    return options;
  }
}
`;

const BODY_CALL =
  "    const { result, output, finalEvidence } = await runTurns(this, options, context, label);\n";
const TRY_CALL = "      result = await invoke(this, options, { result });\n";
const CATCH_CALL =
  "      await recover(this, error, { result, output, finalEvidence }, context);\n";
const FINALLY_CALL = "      await release(this, label);\n";
const IMPORT = (from: string, names: string) =>
  `import { ${names} } from "${from}";\n\n`;

/** The class before any part moved. */
export const BASE =
  OPEN +
  LOCALS +
  TRY_OPEN +
  TRY +
  REST +
  CATCH_OPEN +
  CATCH +
  THROW +
  FINALLY_OPEN +
  FINALLY +
  CLOSE;

/** The class with each part either moved (its call) or kept. */
export function head(moved: Part[] = []) {
  const imports = [
    moved.includes("body") ? IMPORT("./turns.mjs", "runTurns") : "",
    moved.includes("try") ? IMPORT("./invoke.mjs", "invoke") : "",
    moved.includes("catch") ? IMPORT("./recover.mjs", "recover") : "",
    moved.includes("finally") ? IMPORT("./release.mjs", "release") : "",
  ].join("");
  const [catchBody, finallyBody] = [
    moved.includes("catch") ? CATCH_CALL : CATCH,
    moved.includes("finally") ? FINALLY_CALL : FINALLY,
  ];
  const tryBody = (moved.includes("try") ? TRY_CALL : TRY) + REST;
  const inner =
    TRY_OPEN +
    tryBody +
    CATCH_OPEN +
    catchBody +
    THROW +
    FINALLY_OPEN +
    finallyBody +
    CLOSE;
  return (
    imports +
    OPEN +
    (moved.includes("body")
      ? BODY_CALL + CLOSE.slice(CLOSE.indexOf("    return"))
      : LOCALS + inner)
  );
}

export const TURNS = `export async function runTurns(runner, options, context, label) {
${LOCALS.replaceAll("\n    ", "\n  ").replace(/^ {4}/, "  ")}  try {
${(TRY + REST).replaceAll("this", "runner").replaceAll("\n      ", "\n    ").replace(/^ {6}/, "    ")}  } catch (error) {
${(CATCH + THROW).replaceAll("this", "runner").replaceAll("\n      ", "\n    ").replace(/^ {6}/, "    ")}  } finally {
${FINALLY.replaceAll("this", "runner").replace(/^ {6}/, "    ")}  }
  return { result, output, finalEvidence };
}
`;
export const INVOKE = `export async function invoke(runner, options, state) {
  let { result } = state;
  result = await runner.invoke(options);
  return result;
}
`;
export const RECOVER = `export async function recover(runner, error, state, context) {
  let { result, output, finalEvidence } = state;
  output ??= result?.output;
  finalEvidence ??= await runner.capture(error);
  context.log(error, output, finalEvidence);
  return { output, finalEvidence };
}
`;
export const RELEASE = `export async function release(runner, label) {
  await runner.release(label);
}
`;

export const FILES = {
  "invoke.mjs": INVOKE,
  "recover.mjs": RECOVER,
  "release.mjs": RELEASE,
  "turns.mjs": TURNS,
};

const RUNNER = [{ from: "this", to: "runner" }];
const block = (
  within: "try" | "catch" | "finally" | undefined,
  first: string,
  last: string,
  symbol = "Runner.runPhase",
) => ({ symbol, ...(within ? { within } : {}), first, last });

export const BODY_PAIR = pair("cli.mjs", "turns.mjs", {
  blocks: [block(undefined, "let result;", "try")],
  renames: RUNNER,
});
export const TRY_PAIR = pair("cli.mjs", "invoke.mjs", {
  blocks: [block("try", "result = await", "result = await")],
  renames: RUNNER,
});
export const CATCH_PAIR = pair("cli.mjs", "recover.mjs", {
  blocks: [block("catch", "output ??=", "context.log(")],
  renames: RUNNER,
});
export const FINALLY_PAIR = pair("cli.mjs", "release.mjs", {
  blocks: [block("finally", "await this.release", "await this.release")],
  renames: RUNNER,
});
export const PARTS = [
  ["try", TRY_PAIR, "invoke.mjs"],
  ["catch", CATCH_PAIR, "recover.mjs"],
  ["finally", FINALLY_PAIR, "release.mjs"],
] as const;

/** The base class and the given head files, proved with the given pairs. */
export function proveMethod(
  t: test.TestContext,
  files: Record<string, string>,
  pairs: PairSpec[],
  options: { base?: string; stripTypes?: boolean; noAdvisory?: boolean } = {},
) {
  const f = fixture(t, { "cli.mjs": options.base ?? BASE });
  f.write(files);
  return prove(f, pairs, [], {
    ...(options.stripTypes ? { stripTypes: true } : {}),
    ...(options.noAdvisory ? { noAdvisory: true } : {}),
  });
}
