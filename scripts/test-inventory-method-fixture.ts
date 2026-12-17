// Fixtures for the class method move proof tests: a runner class whose methods
// move into functions of an explicit `runner`, the class keeping wrappers.
import test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";

export const RENAME = [{ from: "this", to: "runner" }];

export const CLASS_BASE = `import { log } from "./log.mjs";

export class Runner {
  constructor(name) {
    this.name = name;
  }

  describe(prefix, suffix = "!") {
    return \`\${prefix}\${this.name}\${suffix}\`;
  }

  async capture(turn, { built, extra = 1 } = {}, ...rest) {
    const label = this.name;
    log(label, turn);
    return await this.describe(built, extra, rest);
  }

  read(turn) {
    return turn;
  }
}
`;

/** The parent after the move: wrappers for both methods and the imports. */
export const classHead = (
  describeBody = "return describe(this, prefix, suffix);",
  captureBody = "return await capture(this, turn, { built, extra }, ...rest);",
) => `import { log } from "./log.mjs";
import { capture, describe } from "./methods.mjs";

export class Runner {
  constructor(name) {
    this.name = name;
  }

  describe(prefix, suffix = "!") {
    ${describeBody}
  }

  async capture(turn, { built, extra = 1 } = {}, ...rest) {
    ${captureBody}
  }

  read(turn) {
    return turn;
  }
}
`;

export const METHODS = `import { log } from "./log.mjs";

export function describe(runner, prefix, suffix = "!") {
  return \`\${prefix}\${runner.name}\${suffix}\`;
}

export async function capture(runner, turn, { built, extra = 1 } = {}, ...rest) {
  const label = runner.name;
  log(label, turn);
  return await runner.describe(built, extra, rest);
}
`;

export const FILES = {
  "cli.mjs": CLASS_BASE,
  "log.mjs": "export const log = () => {};\n",
};

/** A scratch repository holding the class at base and the given head files. */
export function moved(
  t: test.TestContext,
  head: Record<string, string>,
  symbols = ["Runner.describe", "Runner.capture"],
  extra: Parameters<typeof prove>[3] = {},
) {
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "methods.mjs": METHODS, ...head });
  return prove(
    f,
    [pair("cli.mjs", "methods.mjs", { symbols, renames: RENAME })],
    [],
    extra,
  );
}
