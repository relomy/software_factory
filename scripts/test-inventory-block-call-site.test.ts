import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const first = { symbol: "run", first: "prepare();", last: "prepare();" };
const second = { symbol: "run", first: "finish();", last: "finish();" };

function callSite(t: test.TestContext, statement: string, both = false) {
  const signature = "async function run(prepare, audit, finish, target)";
  const f = fixture(t, {
    "cli.mjs": `${signature} {
  prepare();
  audit();
  finish();
}
`,
  });
  f.write({
    "cli.mjs": `import { ${both ? "first, " : ""}second } from "./extract.mjs";
${signature} {
  ${both ? "first(prepare);" : "prepare();"}
  audit();
  ${statement}
}
`,
    "extract.mjs": `${both ? "export function first(prepare) { prepare(); }\n" : ""}export function second(finish) { finish(); }
`,
  });
  return prove(f, [
    pair("cli.mjs", "extract.mjs", {
      blocks: both ? [first, second] : [second],
    }),
  ]);
}

for (const statement of [
  "false && second(finish);",
  "(second(finish), audit());",
  "const result = audit(second(finish));",
  "const result = second(finish), extra = audit();",
  "const { result = audit() } = second(finish);",
  "const { [audit()]: result } = second(finish);",
  "const { result: value } = second(finish).prop;",
  "let result = ({ value: target.audit } = await second(finish)).prop;",
  "let result = ({ finish } = second(finish)).prop;",
  "return\n  second(finish);",
]) {
  for (const both of [false, true]) {
    test(`rejects ${statement} with ${both ? "two blocks" : "one block"}`, (t) => {
      const { exitCode, output } = callSite(t, statement, both);
      assert.equal(exitCode, 1, output);
      assert.match(lastLine(output)!, /^RESULT: FAIL/);
      assert.ok(output.includes(statement.split("\n").at(-1)!.trim()), output);
    });
  }
}

for (const statement of [
  "second(finish);",
  "await second(finish);",
  "return second(finish);",
  "return await second(finish);",
  "const value = second(finish);",
  "let { value, nested: [count = 0] } = await second(finish);",
  "var [value] = second(finish);",
  "target = second(finish);",
  "target = await second(finish);",
  "let value = ({ finish } = await second(finish)).prop;",
  'second(() => finish(")", `x${audit()}`));',
]) {
  test(`accepts the call site ${statement}`, (t) => {
    const { exitCode, output } = callSite(t, statement);
    passes(output, exitCode);
    assert.match(output, /\[added call site\]/);
  });
}
