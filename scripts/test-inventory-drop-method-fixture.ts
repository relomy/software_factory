// Fixtures for the `--drop-method` tests: a class whose method `describe` has a
// full body at base, and `capture`, its one caller. Both move to `methods.mjs`;
// `capture` keeps a wrapper and `describe` leaves the class.
import type test from "node:test";
import { fixture, pair, prove } from "./test-inventory-move-fixture.ts";

export const RENAME = [{ from: "this", to: "runner" }];

const IMPORTS = `import { log } from "./log.mjs";
`;

/** The parent before the move; `read` is where another caller may be added. */
export const classBase = (read = "return turn;") => `${IMPORTS}
export class Runner {
  constructor(name) {
    this.name = name;
  }

  // Describes the runner.
  describe(prefix, suffix = "!") {
    log(this.name, prefix);
    return \`\${prefix}\${this.name}\${suffix}\`;
  }

  async capture(turn, { built, extra = 1 } = {}) {
    const label = this.name;
    log(label, turn);
    return await this.describe(built, extra);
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
  async capture(turn, { built, extra = 1 } = {}) {
    return await capture(this, turn, { built, extra });
  }

  read(turn) {
    return turn;
  }
}
`;

/** `describe` as the function the method became. */
export const describeFn = (
  log = "log(runner.name, prefix);",
) => `export function describe(runner, prefix, suffix = "!") {
  ${log}
  return \`\${prefix}\${runner.name}\${suffix}\`;
}
`;

/** `capture` as a function; its call of `describe` is the direct call. */
export const captureFn = (
  call = "describe(runner, built, extra)",
) => `export async function capture(runner, turn, { built, extra = 1 } = {}) {
  const label = runner.name;
  log(label, turn);
  return await ${call};
}
`;

export const methods = (
  describe = describeFn(),
  capture = captureFn(),
  imports = IMPORTS,
) => `${imports}${describe}
${capture}`;

export const FILES = {
  "cli.mjs": classBase(),
  "log.mjs": "export const log = () => {};\n",
};

/** The proof of the move with `describe` moved and deleted, over a head that differs by `head`. */
export function movedAndDeleted(
  t: test.TestContext,
  head: Record<string, string> = {},
  extra: Parameters<typeof prove>[3] = {},
  options: { base?: string; symbols?: string[]; drops?: string[] } = {},
) {
  const f = fixture(t, { ...FILES, "cli.mjs": options.base ?? classBase() });
  f.write({ "cli.mjs": classHead(), "methods.mjs": methods(), ...head });
  const dropMethods = options.drops ?? ["Runner.describe"];
  return prove(
    f,
    [
      pair("cli.mjs", "methods.mjs", {
        // `--drop-method` also lists its method among the symbols.
        symbols: [...(options.symbols ?? ["Runner.capture"]), ...dropMethods],
        dropMethods,
        renames: RENAME,
      }),
    ],
    [],
    extra,
  );
}
