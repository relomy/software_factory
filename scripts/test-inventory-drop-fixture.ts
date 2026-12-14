// Fixtures for the `--drop-wrapper` tests: a class that already keeps a wrapper
// for `describe` (moved earlier), and a method whose move takes its last caller.
import type test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";

export const RENAME = [{ from: "this", to: "runner" }];

const IMPORTS = `import { log } from "./log.mjs";
import { describe } from "./describe.mjs";
`;

/** The parent before the move: a wrapper for `describe`, one caller of it. */
export const classBase = (read = "return turn;") => `${IMPORTS}
export class Runner {
  constructor(name) {
    this.name = name;
  }

  // Describes the runner.
  describe(prefix, suffix = "!") {
    return describe(this, prefix, suffix);
  }

  async capture(turn, { built, extra = 1 } = {}, ...rest) {
    const label = this.name;
    log(label, turn);
    return await this.describe(built, extra, rest);
  }

  read(turn) {
    ${read}
  }
}
`;

/** The parent after the move: `capture` is a wrapper, `describe` is gone. */
export const classHead = (
  members = "",
) => `import { capture } from "./methods.mjs";

export class Runner {
  constructor(name) {
    this.name = name;
  }
${members}
  async capture(turn, { built, extra = 1 } = {}, ...rest) {
    return await capture(this, turn, { built, extra }, ...rest);
  }

  read(turn) {
    return turn;
  }
}
`;

export const methods = (
  call = "describe(runner, built, extra, rest)",
  imports = IMPORTS,
) => `${imports}
export async function capture(runner, turn, { built, extra = 1 } = {}, ...rest) {
  const label = runner.name;
  log(label, turn);
  return await ${call};
}
`;

export const FILES = {
  "cli.mjs": classBase(),
  "log.mjs": "export const log = () => {};\n",
  "describe.mjs": "export const describe = () => 1;\n",
};

const SYMBOLS = ["Runner.capture"];

/** The proof of the move with the drop, over a head that differs by `head`. */
export function dropped(
  t: test.TestContext,
  head: Record<string, string> = {},
  extra: Parameters<typeof prove>[3] = {},
  options: { base?: string; drops?: string[] } = {},
) {
  const f = fixture(t, { ...FILES, "cli.mjs": options.base ?? classBase() });
  f.write({ "cli.mjs": classHead(), "methods.mjs": methods(), ...head });
  return prove(
    f,
    [
      pair("cli.mjs", "methods.mjs", {
        symbols: SYMBOLS,
        renames: RENAME,
        dropWrappers: options.drops ?? ["Runner.describe"],
      }),
    ],
    [],
    extra,
  );
}
