// A nested block that ends in a `try`/`catch` whose every path returns or throws
// is replaced by `return await <call>`: the call returns for the block, and
// nothing after the block could have run. A path that can fall through fails.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const OPEN = `export async function runTask(options, log) {
  const label = options.label;
  try {
    log("start", label);
`;
const CLOSE = `  } finally {
    log("done", label);
  }
}
`;
const flow = (inside: string, handler: string) => `    try {
${inside}    } catch (error) {
${handler}    }
`;
const RETURNS = `      const result = await execute(options);
      return await finish(result);
`;
const THROWS = `      log("failed", error);
      throw error;
`;

const BLOCK = {
  symbol: "runTask",
  within: "try" as const,
  first: "try",
  last: "try",
};
const CALL = "    return await runFlow(options, log);\n";

function prove8(
  t: test.TestContext,
  flowText: string,
  call = CALL,
  body = flowText,
) {
  const f = fixture(t, { "a.mjs": OPEN + flowText + CLOSE });
  f.write({
    "flow.ts": `export async function runFlow(options: Options, log: Log) {\n${body}}\n`,
    "a.mjs": OPEN + call + CLOSE,
  });
  return prove(f, [pair("a.mjs", "flow.ts", { blocks: [BLOCK] })], [], {
    stripTypes: true,
  });
}

test("return await replaces a try and catch whose every path returns or throws", (t) => {
  const { exitCode, output } = prove8(t, flow(RETURNS, THROWS));
  passes(output, exitCode);
  assert.match(output, /\[added call site\]/);
});

test("a loop that never breaks ends the try body", (t) => {
  const loop = `      while (true) {\n        const next = await step(options);\n        if (next.done) return await finish(next);\n      }\n`;
  const { exitCode, output } = prove8(t, flow(loop, THROWS));
  passes(output, exitCode);
});

test("a catch that can fall through fails", (t) => {
  const { exitCode, output } = prove8(
    t,
    flow(RETURNS, `      log("failed", error);\n`),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] runTask/);
  assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
});

test("an if without else at the end of the try body fails", (t) => {
  const inside = `      const result = await execute(options);\n      if (result.ok) return await finish(result);\n`;
  const { exitCode, output } = prove8(t, flow(inside, THROWS));
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] runTask/);
});

test("a loop that can break fails", (t) => {
  const loop = `      while (true) {\n        const next = await step(options);\n        if (next.done) break;\n      }\n`;
  const { exitCode, output } = prove8(t, flow(loop, THROWS));
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] runTask/);
});

test("a try with a finally clause is not modelled and fails", (t) => {
  const text = `${flow(RETURNS, THROWS).trimEnd()} finally {\n      log("inner");\n    }\n`;
  const { exitCode, output } = prove8(t, text);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] runTask/);
});

test("return without await fails even when every path ends", (t) => {
  const { exitCode, output } = prove8(
    t,
    flow(RETURNS, THROWS),
    "    return runFlow(options, log);\n",
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] runTask/);
});
