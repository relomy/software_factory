// What the extracted function may add around the block: its signature, a
// destructuring of its own parameters before, and one final return of plain
// names after. Anything that can run code is a difference.
import assert from "node:assert/strict";
import test from "node:test";
import { STEPS_BODY, steps } from "./test-inventory-block-fixture.ts";
import { lastLine, passes } from "./test-inventory-move-fixture.ts";

const around = (before: string, after: string, params = "options") =>
  `export function extract(${params}) {\n${before}${STEPS_BODY}${after}}\n`;

function fails(module: string) {
  return (t: test.TestContext) => {
    const { exitCode, output } = steps(t, module);
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
    assert.match(output, /\[added\]|\[changed\]/);
  };
}

for (const ret of [
  "  return second;\n",
  "  return { second };\n",
  "  return { second, first };\n",
  "  return { value: second };\n",
  "  return [first, second];\n",
  "  return;\n",
  "",
]) {
  test(`the final ${JSON.stringify(ret)} is a plain wrapper`, (t) => {
    const { exitCode, output } = steps(t, around("", ret));
    passes(output, exitCode);
  });
}

test("a destructuring of a parameter is a plain wrapper", (t) => {
  const { exitCode, output } = steps(
    t,
    around("  const { label, other: renamed, count = 0 } = options;\n", ""),
  );
  passes(output, exitCode);
});

for (const [title, ret] of [
  ["a call in the return", "  return audit({ second });\n"],
  ["a call inside an object in the return", "  return { second: audit() };\n"],
  ["an expression in the return", "  return second + 1;\n"],
  ["an await in the return", "  return await second;\n"],
  ["a member in the return", "  return second.value;\n"],
  ["a spread in the return", "  return { ...second };\n"],
  ["a final call that is not a return", "  audit(second);\n"],
  ["a final assignment that is not a return", "  other = second;\n"],
] as const) {
  test(`${title} fails`, fails(around("", ret)));
}

for (const [title, before] of [
  ["a call in a destructuring default", "  const { x = audit() } = options;\n"],
  [
    "a member in a destructuring default",
    "  const { x = globalThis.y } = options;\n",
  ],
  [
    "a destructuring of something that is not a parameter",
    "  const { x } = globalThis;\n",
  ],
  ["a destructuring of a member", "  const { x } = options.inner;\n"],
  ["a destructuring of a call", "  const { x } = audit(options);\n"],
  ["a plain declaration", "  const x = options;\n"],
] as const) {
  test(`${title} before the block fails`, fails(around(before, "")));
}

test("a final statement that is not a return does not count as one", (t) => {
  const { exitCode, output } = steps(t, around("", "  audit(second);\n"));
  assert.equal(exitCode, 1, output);
  assert.match(output, /\+ extract\.mjs:\d: +audit\(second\);/);
});

for (const params of [
  "options, loadConfig = audit()",
  "options, loadConfig = `${audit()}`",
  "options, { commands = audit() } = {}",
  "options, loadConfig = tag`a`",
  "options, pattern = /a/",
  "options, other = globalThis.y",
  "options, other = options",
  "options, loadConfig = () => audit()",
]) {
  test(
    `a signature default that can run code fails: ${params}`,
    fails(around("", "", params)),
  );
}

for (const params of [
  "options, count = 0, name = 'a', flag = true, nothing = null, list = [], opts = {}",
  "options, { commands = null, depth = 2 } = {}",
  "options, plain = `plain`",
  "options, ...rest",
]) {
  test(`literal signature defaults are plain: ${params}`, (t) => {
    const { exitCode, output } = steps(t, around("", "", params));
    passes(output, exitCode);
  });
}
