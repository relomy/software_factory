// Comments cannot change runtime behaviour, so under --strip-types a difference
// made only of comments is listed as `[comment]` and is not an advisory. A
// difference that mixes a comment with code stays a runtime difference, and
// without the flag a comment edit still fails the pure move.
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

const BASE = "const total = items.length;\nconst label = name;\n";

test("a head that adds only a header comment is a plain PASS with a [comment] line", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({
    "a.mjs": "",
    "a.ts": `// Counts the items.\n${BASE.replace("const label", "const label: string")}`,
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(output, /\[comment\].*\n\s+\+ a\.ts:1: \/\/ Counts the items\./);
  assert.doesNotMatch(output, /runtime difference/);
  assert.doesNotMatch(output, /advisory/);
});

test("a comment edited inside the code is a [comment], not a runtime difference", (t) => {
  const f = fixture(t, { "a.mjs": `// one\n${BASE}` });
  f.write({ "a.mjs": "", "a.ts": `// two\n${BASE}` });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(output, /\[comment\]/);
  assert.doesNotMatch(output, /runtime difference/);
});

test("a difference that mixes a comment with a code change is still a runtime-difference advisory", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({
    "a.mjs": "",
    "a.ts": BASE.replace("items.length", "items./* note */ size"),
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode, 1);
  assert.match(output, /\[runtime difference: changed\]/);
  assert.doesNotMatch(output, /\[comment\]/);
});

test("a comment edit inside a moved block still fails the pure move without --strip-types", (t) => {
  const f = fixture(t, { "a.mjs": `// one\n${BASE}` });
  f.write({ "a.mjs": "", "b.mjs": `// two\n${BASE}` });
  const { exitCode, output } = proveWith(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /RESULT: FAIL/);
  assert.doesNotMatch(output, /\[comment\]/);
});

for (const [title, head] of [
  ["a changed hashbang", "#!/usr/bin/env bun\nconst a = 1;\n"],
  ["a removed hashbang", "const a = 1;\n"],
] as const) {
  test(`${title} is a runtime-difference advisory, not a [comment]`, (t) => {
    const f = fixture(t, { "a.mjs": "#!/usr/bin/env node\nconst a = 1;\n" });
    f.write({ "a.mjs": "", "a.ts": head });
    const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
    passes(output, exitCode, 1);
    assert.match(output, /\[runtime difference: /);
    assert.doesNotMatch(output, /\[comment\]/);
  });
}
