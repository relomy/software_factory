// The three promise rules, through the ratchet command line in a scratch
// repository with this repository's lint and TypeScript config.
import assert from "node:assert/strict";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  ok,
} from "./test-support/ratchet-rule-fixture.ts";

const floating = "typescript(no-floating-promises)";
const later = "const later = async (): Promise<void> => {};\n";
const bad = {
  [floating]: `${later}later();\nexport {};\n`,
  "typescript(no-misused-promises)": `${later}export const run = (on: (listener: () => void) => void) => on(later);\n`,
  "typescript(await-thenable)": `export const run = async () => {\n  await 1;\n};\n`,
};
const file = "scripts/probe.ts";

for (const [rule, content] of Object.entries(bad)) {
  test(`${rule}: a finding in a new file fails`, (t) => {
    const { write, run } = fixture(t);
    write(file, content);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`${file}:`), result.stderr);
    assert.ok(result.stderr.includes(rule), result.stderr);
  });
}

test("an Allowance entry cannot be added for a floating promise", (t) => {
  const { write, run } = fixture(t);
  write(file, bad[floating] ?? "");
  write(
    allowance,
    entries({ "big.ts": { "test/count": 1 }, [file]: { [floating]: 1 } }),
  );
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /allowance grew from 0 to 1/);
});

test("node:test calls and SeatbeltTest wrappers may be left unhandled", (t) => {
  const { write, run } = fixture(t);
  write(
    file,
    [
      'import test, { describe, it } from "node:test";',
      "interface SeatbeltTest {",
      "  (name: string, body: () => void): Promise<void>;",
      "}",
      "declare const testWithSeatbelt: SeatbeltTest;",
      'test("a", () => {});',
      'it("b", () => {});',
      'describe("c", () => {});',
      'testWithSeatbelt("d", () => {});',
      "",
    ].join("\n"),
  );
  ok(run());
});
