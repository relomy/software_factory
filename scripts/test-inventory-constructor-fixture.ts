// Fixtures for the class constructor move proof tests: a runner whose
// constructor, with a destructured parameter that has defaults, moves into
// `configureRunner(runner, options)` and the class keeps a one-statement wrapper.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";

export const RENAME = [{ from: "this", to: "runner" }];
export const CONSTRUCTOR = "Runner.constructor=configureRunner";

const PATTERN = `{
    name,
    timeout = DEFAULT_TIMEOUT,
    isReady = () => false,
  } = {}`;

export const CLASS_BASE = `import { DEFAULT_TIMEOUT } from "./defaults.mjs";

export class Runner {
  reportsReadiness = true;

  constructor(${PATTERN}) {
    if (!name) {
      throw new Error("name is required");
    }
    this.name = name;
    this.timeout = timeout;
    this.isReady = isReady;
  }

  describe() {
    return this.name;
  }
}
`;

/** The parent after the move: the one-statement wrapper and the import. */
export const classHead = (
  wrapper = "constructor(options) {\n    configureRunner(this, options);\n  }",
) => `import { configureRunner } from "./configure.mjs";

export class Runner {
  reportsReadiness = true;

  ${wrapper}

  describe() {
    return this.name;
  }
}
`;

/** The head function: the constructor body, one added leading parameter. */
export const configure = (
  body = `if (!name) {
    throw new Error("name is required");
  }
  runner.name = name;
  runner.timeout = timeout;
  runner.isReady = isReady;`,
  pattern = PATTERN,
) => `import { DEFAULT_TIMEOUT } from "./defaults.mjs";

export function configureRunner(runner, ${pattern}) {
  ${body}
}
`;

export const FILES = {
  "cli.mjs": CLASS_BASE,
  "defaults.mjs": "export const DEFAULT_TIMEOUT = 1000;\n",
};

/** A scratch repository holding the class at base and the given head files. */
export function moved(
  t: test.TestContext,
  head: Record<string, string>,
  extra: Parameters<typeof prove>[3] = {},
  symbols = [CONSTRUCTOR],
) {
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "configure.mjs": configure(), ...head });
  return prove(
    f,
    [pair("cli.mjs", "configure.mjs", { symbols, renames: RENAME })],
    [],
    extra,
  );
}
