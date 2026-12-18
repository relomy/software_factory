// The move proof prints the count of each advisory kind directly before RESULT,
// so a pull request body can paste it instead of counting by hand.
import assert from "node:assert/strict";
import test from "node:test";
import { summarize } from "./test-inventory-move-report.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const KINDS = /^advisory by kind: .*$/m;
const strip = { stripTypes: true };

function kindsLine(output: string): string | undefined {
  return output.match(KINDS)?.[0];
}

function countsOf(line: string): number[] {
  return line
    .replace("advisory by kind: ", "")
    .split(", ")
    .map((part) => Number(part.split(" ")[0]));
}

const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0);

test("advisory kinds across two pairs add up to the RESULT count, most first, directly before RESULT", (t) => {
  const f = fixture(t, {
    "a.mjs": "const one = (a) => f(a);\nconst two = (a) => f(a);\n",
    "c.mjs": "const three = (a) => f(a);\n",
  });
  f.write({
    "a.ts":
      "const one = (a: string) => f(a) + 1;\nconst two = (a: string) => f(a) + 2;\n",
    "c.ts": "const three = (a: string) => g(a);\n",
  });
  const result = prove(
    f,
    [pair("a.mjs", "a.ts"), pair("c.mjs", "c.ts")],
    [],
    strip,
  );
  const line = kindsLine(result.output);
  assert.ok(line, result.output);
  const lines = result.output.trimEnd().split("\n");
  assert.equal(lines.at(-2), line);
  const total = Number(
    lastLine(result.output)?.match(/\((\d+) advisory\)/)?.[1],
  );
  assert.equal(sum(countsOf(line)), total, result.output);
  const counts = countsOf(line);
  assert.deepEqual(
    counts,
    [...counts].sort((a, b) => b - a),
  );
  assert.ok(counts.length >= 2, line);
  assert.equal(result.output.match(/^advisory by kind:/gm)?.length, 1);
});

test("advisories past the listing cut-off are all counted", (t) => {
  const many = 45;
  const base = Array.from(
    { length: many },
    (_, i) => `const v${i} = f(${i});\n`,
  );
  const head = Array.from(
    { length: many },
    (_, i) => `const v${i} = f(${i}) + 1;\n`,
  );
  const f = fixture(t, { "a.mjs": base.join("") });
  f.write({ "a.ts": head.join("") });
  const result = prove(f, [pair("a.mjs", "a.ts")], [], strip);
  assert.match(result.output, /and \d+ more advisories/);
  const line = kindsLine(result.output);
  assert.ok(line, result.output);
  const total = Number(
    lastLine(result.output)?.match(/\((\d+) advisory\)/)?.[1],
  );
  assert.ok(total > 40, result.output);
  assert.equal(sum(countsOf(line)), total);
});

test("the line is the same with --summary and printed when --no-advisory fails the run", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f(value);\n" });
  f.write({
    "a.mjs": "",
    "a.ts": "export const run = (value: string) => f(value) + 1;\n",
  });
  const full = prove(f, [pair("a.mjs", "a.ts")], [], strip);
  const summary = prove(f, [pair("a.mjs", "a.ts")], [], {
    ...strip,
    summary: true,
  });
  assert.ok(kindsLine(full.output), full.output);
  assert.equal(kindsLine(summary.output), kindsLine(full.output));
  const strict = prove(f, [pair("a.mjs", "a.ts")], [], {
    ...strip,
    noAdvisory: true,
  });
  assert.equal(strict.exitCode, 1);
  assert.equal(kindsLine(strict.output), kindsLine(full.output));
  assert.equal(lastLine(strict.output), "RESULT: FAIL (exit 1): 1 advisory");
  assert.equal(
    strict.output.trimEnd().split("\n").at(-2),
    kindsLine(full.output),
  );
});

test("a run with no advisory prints no such line", (t) => {
  const f = fixture(t, { "a.mjs": "function f() {\n  return g();\n}\n" });
  f.write({ "b.ts": "export function f() {\n  return g();\n}\n" });
  const result = prove(f, [pair("a.mjs", "b.ts")]);
  passes(result.output, result.exitCode);
  assert.doesNotMatch(result.output, /advisory by kind/);
});

test("equal counts are ordered by label so the same input prints the same line", () => {
  const kinds = new Map([
    ["runtime difference: changed", 2],
    ["erased satisfies", 2],
    ["normalized trailing comma", 3],
  ]);
  const { advisoryKinds } = summarize({
    blocks: [],
    problems: [],
    failures: 0,
    tolerated: 0,
    advisory: 7,
    advisoryKinds: kinds,
    pairs: 1,
    unaligned: 0,
  });
  assert.equal(
    advisoryKinds,
    "advisory by kind: 3 normalized trailing comma, 2 erased satisfies, 2 runtime difference: changed",
  );
});
