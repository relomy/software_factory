// Under --strip-types the parentheses that only a cast needed (`(error as Error).message`) are removed and flagged,
// in a plain pair and in a moved block, in code and in a template substitution. Parentheses that mean something stay.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  pair,
  passes,
  prove as proveWith,
} from "./test-inventory-move-fixture.ts";
import type { Fixture } from "./test-inventory-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

const prove = (f: Fixture, pairs: PairSpec[]) =>
  proveWith(f, pairs, [], { stripTypes: true });

const BASE = "const a = error.message;\nconst b = `x ${error.code}`;\n";

function plain(t: test.TestContext, head: string) {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({ "a.mjs": "", "a.ts": head });
  return prove(f, [pair("a.mjs", "a.ts")]);
}

test("a cast of a name in grouping parentheses is proven equal and flagged, in code and in a template", (t) => {
  const { exitCode, output } = plain(
    t,
    "const a = (error as Error).message;\nconst b = `x ${(error as { code?: string }).code}`;\n",
  );
  passes(output, exitCode, 2);
  assert.match(
    output,
    /\[erased cast parentheses\] a\.ts:1: .*\(error as Error\)\.message/,
  );
  assert.match(output, /\[erased cast parentheses\] a\.ts:2: /);
  assert.doesNotMatch(output, /\[runtime difference/);
});

test("a cast of a member chain and a double cast lose their parentheses too", (t) => {
  const f = fixture(t, { "a.mjs": "const a = state.error.message;\n" });
  f.write({
    "a.mjs": "",
    "a.ts": "const a = (state.error as unknown as Error).message;\n",
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode, 1);
});

test("a moved block takes the same tolerance, and a changed block still fails", (t) => {
  const f = fixture(t, {
    "a.mjs":
      "function run(error) {\n  const a = error.message;\n  return a;\n}\n",
  });
  const body = (read: string) =>
    `export function extract(error: unknown) {\n  const a = ${read};\n  return a;\n}\n`;
  f.write({
    "a.mjs":
      'import { extract } from "./b.ts";\n\nfunction run(error) {\n  const a = extract(error);\n  return a;\n}\n',
    "b.ts": body("(error as Error).message"),
  });
  const block = {
    symbol: "run",
    first: "const a = error.message;",
    last: "const a = error.message;",
  };
  const spec = pair("a.mjs", "b.ts", { blocks: [block] });
  const ok = prove(f, [spec]);
  passes(ok.output, ok.exitCode, 1);
  assert.match(ok.output, /\[erased cast parentheses\] b\.ts:2: /);
  f.write({ "b.ts": body("(error as Error).code") });
  const broken = prove(f, [spec]);
  assert.equal(broken.exitCode, 1, broken.output);
});

test("parentheses that mean something stay a difference", (t) => {
  // The base has no parentheses where the head's would be blanked, so a blanked pair would
  // read as equal: it must instead show as a difference, with nothing flagged as erased.
  const cases = [
    ["const a = error.message;\n", "const a = f(error as Error).message;\n"],
    [
      "const a = error + other.message;\n",
      "const a = (error + other as Error).message;\n",
    ],
    [
      "const a = await error.message;\n",
      "const a = (await error as Error).message;\n",
    ],
    ["if error {}\n", "if (error as Error) {}\n"],
  ];
  for (const [base, head] of cases) {
    const f = fixture(t, { "a.mjs": base! });
    f.write({ "a.mjs": "", "a.ts": head! });
    const { output } = prove(f, [pair("a.mjs", "a.ts")]);
    assert.doesNotMatch(output, /erased cast parentheses/, head);
    assert.match(output, /\[runtime difference: /, head);
  }
});

test("parentheses the original has too are compared as written, not blanked", (t) => {
  const cases = [
    [
      "const a = (error + other).message;\n",
      "(error + other as Error).message",
    ],
    ["const a = (await error).message;\n", "(await error as Error).message"],
    ["if (error) {}\n", "if (error as Error) {}"],
    ["const a = f(error).message;\n", "f(error as Error).message"],
  ];
  for (const [base, head] of cases) {
    const f = fixture(t, { "a.mjs": base! });
    f.write({
      "a.mjs": "",
      "a.ts": head!.startsWith("if") ? `${head}\n` : `const a = ${head};\n`,
    });
    const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
    passes(output, exitCode);
    assert.doesNotMatch(output, /erased cast parentheses/, head);
  }
});
