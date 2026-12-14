// A mixed head module holds whole functions moved from a source file (one
// `--symbol` pair) and functions extracted from blocks of a source function
// (one `--block` pair) on the same two files. Each pair's head side is the head
// file less what another pair of that head file claims, in any pair order.
import assert from "node:assert/strict";
import test from "node:test";
import {
  STEPS_BASE,
  STEPS_BLOCK,
  STEPS_BODY,
  STEPS_HEAD,
  extractModule,
} from "./test-inventory-block-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const DESCRIBE =
  "export function describe(options) {\n  return options.label;\n}\n";
const BASE = `${DESCRIBE}\n${STEPS_BASE}`;
const MIXED = `${DESCRIBE}\n${extractModule(STEPS_BODY)}`;
const AUDIT =
  "\nexport function audit(options) {\n  return options.audit;\n}\n";

const whole = pair("cli.mjs", "extract.mjs", { symbols: ["describe"] });
const block = pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] });
const orders = [
  ["symbol pair first", [whole, block]],
  ["block pair first", [block, whole]],
] as const;

function mixed(t: test.TestContext, head = MIXED) {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": STEPS_HEAD, "extract.mjs": head });
  return f;
}

for (const [order, pairs] of orders) {
  test(`a mixed head module passes, ${order}`, (t) => {
    const { exitCode, output } = prove(mixed(t), [...pairs]);
    passes(output, exitCode);
    assert.match(output, /move proof: 2 pairs, 0 differences/);
    assert.doesNotMatch(output, /\[added\]/);
  });

  test(`a declaration no pair claims still fails as added, ${order}`, (t) => {
    const { exitCode, output } = prove(mixed(t, MIXED + AUDIT), [...pairs]);
    assert.equal(exitCode, 1, output);
    assert.match(output, /\[added\]/);
    assert.match(output, /\+ extract\.mjs:\d+: export function audit/);
    assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
  });

  test(`an edit inside a claimed function still fails, ${order}`, (t) => {
    const edited = MIXED.replace("options.label", "options.title");
    const { exitCode, output } = prove(mixed(t, edited), [...pairs]);
    assert.equal(exitCode, 1, output);
    assert.match(output, /- cli\.mjs:2: {3}return options\.label;/);
    assert.match(output, /\+ extract\.mjs:2: {3}return options\.title;/);
  });

  test(`a mixed head module passes under --strip-types, ${order}`, (t) => {
    const f = fixture(t, { "cli.mjs": BASE });
    f.write({
      "cli.mjs": STEPS_HEAD.replace("extract.mjs", "extract.ts"),
      "extract.ts": MIXED.replace("(options)", "(options: Options)").replace(
        "(options)",
        "(options: Options)",
      ),
    });
    const retargeted = pairs.map((p) =>
      pair(p.base, "extract.ts", { symbols: p.symbols, blocks: p.blocks }),
    );
    const { exitCode, output } = prove(f, retargeted, [], {
      stripTypes: true,
    });
    assert.equal(exitCode, 0, output);
    assert.doesNotMatch(output, /\[added\]/);
  });
}

test("a block pair alone leaves the other functions of the head module added", (t) => {
  const { exitCode, output } = prove(mixed(t), [block]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[added\]/);
  assert.match(output, /\+ extract\.mjs:1: export function describe/);
});

test("a head declaration selected by two pairs is refused", (t) => {
  assert.throws(
    () => prove(mixed(t), [whole, { ...whole }]),
    /extract\.mjs declares describe, claimed by pairs 1 and 2/,
  );
});

test("a head function holding a block and also selected by symbol is refused", (t) => {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY).replace("extract", "describe"),
  });
  assert.throws(
    () => prove(f, [whole, block]),
    /extract\.mjs declares describe, claimed by pairs 1 and 2/,
  );
});
