// A typed head under --strip-types: for a block, every runtime difference is a
// difference, not an advisory, unless the author declared it with --rename.
import assert from "node:assert/strict";
import test from "node:test";
import {
  LOOP_BASE,
  LOOP_BLOCK,
  LOOP_HEAD,
  LOOP_RENAMES,
  SUM_TS,
} from "./test-inventory-block-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

function typed(
  t: test.TestContext,
  files: { cli?: string; sum?: string; renames?: typeof LOOP_RENAMES } = {},
) {
  const f = fixture(t, { "cli.mjs": LOOP_BASE });
  f.write({
    "cli.mjs": files.cli ?? LOOP_HEAD,
    "sum.ts": files.sum ?? SUM_TS,
  });
  return prove(
    f,
    [
      pair("cli.mjs", "sum.ts", {
        blocks: [LOOP_BLOCK],
        renames: files.renames ?? LOOP_RENAMES,
      }),
    ],
    [],
    { stripTypes: true },
  );
}

function fails(result: { exitCode: number; output: string }) {
  assert.equal(result.exitCode, 1, result.output);
  assert.match(lastLine(result.output)!, /^RESULT: FAIL \(exit 1\)/);
  assert.doesNotMatch(result.output, /\[runtime difference/);
}

test("a correct move with its declared rename is a clean PASS, listing the signature, call site and import", (t) => {
  const { exitCode, output } = typed(t);
  // The declared rename is one advisory, so the verdict is never a bare PASS.
  passes(output, exitCode, 1);
  assert.match(
    output,
    /\[applied rename\] options\.values -> values \(1 occurrence\)/,
  );
  assert.match(output, /\+ sum\.ts:1: export function sumDoubled\(values/);
  assert.match(output, /\[added call site\]/);
  assert.match(
    output,
    /\+ cli\.mjs:5: {3}const total = sumDoubled\(options\.values\);/,
  );
  assert.match(output, /\[added import\] \.\/sum\.ts/);
});

test("without the rename the substituted statement fails and is named", (t) => {
  const result = typed(t, { renames: [] });
  fails(result);
  assert.match(
    result.output,
    /- cli\.mjs:4: {3}for \(const n of options\.values\)/,
  );
});

test("a rename that matches nothing in the block is an error", (t) => {
  assert.throws(
    () => typed(t, { renames: [{ from: "options.nothing", to: "x" }] }),
    /--rename options\.nothing matches nothing in the block/,
  );
});

test("a dropped statement in a typed head fails", (t) => {
  const result = typed(t, {
    sum: SUM_TS.replace("  let total = 0;\n", ""),
  });
  fails(result);
  assert.match(result.output, /- cli\.mjs:3: {3}let total = 0;/);
});

test("a changed statement in a typed head fails, narrowed to the tokens that differ", (t) => {
  const result = typed(t, { sum: SUM_TS.replace("n * 2", "n * 3") });
  fails(result);
  assert.match(result.output, /- cli\.mjs:5: {5}total \+= n \* 2;/);
  assert.match(result.output, /\+ sum\.ts:4: {5}total \+= n \* 3;/);
  assert.doesNotMatch(result.output, /- cli\.mjs:4:/);
});

test("a call site away from the block's position fails", (t) => {
  const moved = LOOP_HEAD.replace(
    "  const total = sumDoubled(options.values);\n  console.log(label, total);\n",
    "  console.log(label, total);\n  const total = sumDoubled(options.values);\n",
  );
  const result = typed(t, { cli: moved });
  fails(result);
  assert.match(result.output, /\[block without call site\]/);
});

test("a call site that does not call the extracted function fails", (t) => {
  const result = typed(t, {
    cli: LOOP_HEAD.replace("sumDoubled(options.values)", "options.values"),
  });
  fails(result);
  assert.match(result.output, /\[block without call site\]/);
});

test("an unrelated statement added to the source function fails", (t) => {
  const result = typed(t, {
    cli: LOOP_HEAD.replace(
      "  console.log(label, total);\n",
      "  audit(label);\n  console.log(label, total);\n",
    ),
  });
  fails(result);
  assert.match(result.output, /\+ cli\.mjs:6: {3}audit\(label\);/);
});

test("a second statement in the slot of the block fails", (t) => {
  const result = typed(t, {
    cli: LOOP_HEAD.replace(
      "  const total = sumDoubled(options.values);\n",
      "  const total = sumDoubled(options.values);\n  audit(total);\n",
    ),
  });
  fails(result);
  assert.match(result.output, /\+ cli\.mjs:6: {3}audit\(total\);/);
});

test("a changed signature of the source function fails", (t) => {
  const result = typed(t, {
    cli: LOOP_HEAD.replace("executeRun(options)", "executeRun(options, extra)"),
  });
  fails(result);
  assert.match(result.output, /\[changed\]/);
});

test("an unrelated statement added to the extracted function fails", (t) => {
  for (const sum of [
    SUM_TS.replace(
      "  let total = 0;\n",
      "  audit(values);\n  let total = 0;\n",
    ),
    SUM_TS.replace("  return total;\n", "  audit(total);\n  return total;\n"),
    SUM_TS + "audit();\n",
  ]) {
    const result = typed(t, { sum });
    fails(result);
    assert.match(result.output, /\+ sum\.ts:\d: +audit\(/);
  }
});

test("destructuring the parameter and returning the result are the only wrapper statements", (t) => {
  const sum = `export function sumDoubled({ values }: { values: number[] }): number {
  let total = 0;
  for (const n of values) {
    total += n * 2;
  }
  return total;
}
`;
  const { exitCode, output } = typed(t, { sum });
  passes(output, exitCode, 1);
  const destructured = `export function sumDoubled(options: { values: number[] }): number {
  const { values } = options;
  let total = 0;
  for (const n of values) {
    total += n * 2;
  }
  return total;
}
`;
  const second = typed(t, { sum: destructured });
  passes(second.output, second.exitCode, 1);
});
