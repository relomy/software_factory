// A block moved out of a function (a seam of executeRun, say) is proved against
// the head function that now holds it; the call site left behind is listed.
import assert from "node:assert/strict";
import test from "node:test";
import {
  STEPS_BASE,
  STEPS_BLOCK,
  STEPS_BODY,
  STEPS_HEAD,
  extractModule,
  steps,
} from "./test-inventory-block-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

test("a block moved verbatim into an untyped function passes without an advisory", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY),
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /move proof: 1 pair, 0 differences, \d+ tolerated/);
  assert.match(output, /\[added call site\]/);
});

test("a changed statement in the moved block fails and is named", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule(STEPS_BODY.replace("finish(first)", "finish(other)")),
  );
  assert.equal(exitCode, 1, output);
  // The block was found and the call site listed: only the named line fails.
  assert.match(output, /\[added call site\]/);
  assert.match(output, /\[changed\]/);
  assert.match(output, /- cli\.mjs:4: {3}const second = finish\(first\);/);
  assert.match(output, /\+ extract\.mjs:3: {3}const second = finish\(other\);/);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\): move proof: /);
});

test("a dropped statement in the moved block fails and is named", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule("  const second = finish(first);\n"),
  );
  assert.equal(exitCode, 1, output);
  // The block was found and the call site listed: only the named line fails.
  assert.match(output, /\[added call site\]/);
  assert.match(output, /\[(removed|changed)\]/);
  assert.match(output, /- cli\.mjs:3: {3}const first = prepare\(options\);/);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
});

test("two reordered statements in the moved block fail and are named", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule(
      "  const second = finish(first);\n  const first = prepare(options);\n",
    ),
  );
  assert.equal(exitCode, 1, output);
  // The block was found and the call site listed: only the named line fails.
  assert.match(output, /\[added call site\]/);
  assert.match(output, /- cli\.mjs:\d: {3}const (first|second) = /);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
});

test("a statement inserted inside the moved block fails as added", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule(
      "  const first = prepare(options);\n  audit(first);\n  const second = finish(first);\n",
    ),
  );
  assert.equal(exitCode, 1, output);
  // The block was found and the call site listed: only the named line fails.
  assert.match(output, /\[added call site\]/);
  assert.match(output, /\[added\]/);
  assert.match(output, /\+ extract\.mjs:3: {3}audit\(first\);/);
});

test("a statement removed from the function and absent from the head module fails", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule(STEPS_BODY),
    STEPS_HEAD.replace("  console.log(label, second);\n", ""),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[(removed|changed)\]/);
  assert.match(output, /- cli\.mjs:5: {3}console\.log\(label, second\);/);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
});

test("a statement outside the block's anchors that moved with it fails until the anchors cover it", (t) => {
  const base = STEPS_BASE.replace(
    "  const first",
    "  const extra = options.extra;\n  const first",
  );
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(
      `  const extra = options.extra;\n${STEPS_BODY}`,
    ),
  });
  const run = (first: string) =>
    prove(f, [
      pair("cli.mjs", "extract.mjs", { blocks: [{ ...STEPS_BLOCK, first }] }),
    ]);
  const lost = run(STEPS_BLOCK.first);
  assert.equal(lost.exitCode, 1, lost.output);
  assert.match(lost.output, /- cli\.mjs:3: {3}const extra = options\.extra;/);
  const covered = run("const extra = options.extra;");
  passes(covered.output, covered.exitCode);
});

test("a block of one statement passes", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD.replace(
      "  const second = extract(options);",
      "  const first = prepare(options);\n  const second = extract(first);",
    ),
    "extract.mjs":
      "export function extract(first) {\n  const second = finish(first);\n  return second;\n}\n",
  });
  const single = "const second = finish(first);";
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "extract.mjs", {
      blocks: [{ symbol: "executeRun", first: single, last: single }],
    }),
  ]);
  passes(output, exitCode);
});

test("a block with no call site at its place fails", (t) => {
  const { exitCode, output } = steps(
    t,
    extractModule(STEPS_BODY),
    STEPS_HEAD.replace("  const second = extract(options);\n", ""),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\] executeRun/);
  assert.match(output, /- cli\.mjs:3: {3}const first = prepare\(options\);/);
});

test("two blocks in one pair each need a call site in their original slot", (t) => {
  const f = fixture(t, {
    "cli.mjs": `function run() {
  prepare();
  audit();
  finish();
}
`,
  });
  const head = `import { first, second } from "./extract.mjs";
function run() {
  first();
  audit();
  second();
}
`;
  const extract = `export function first() { prepare(); }
export function second() { finish(); }
`;
  const pairs = [
    pair("cli.mjs", "extract.mjs", {
      blocks: [
        { symbol: "run", first: "prepare();", last: "prepare();" },
        { symbol: "run", first: "finish();", last: "finish();" },
      ],
    }),
  ];
  const run = (source: string) => {
    f.write({ "cli.mjs": source, "extract.mjs": extract });
    return prove(f, pairs);
  };
  const correct = run(head);
  passes(correct.output, correct.exitCode);
  assert.equal(correct.output.match(/\[added call site\]/g)?.length, 2);

  const missing = run(head.replace("  second();\n", ""));
  assert.equal(missing.exitCode, 1, missing.output);
  assert.match(missing.output, /\[block without call site\]/);

  const swapped = run(
    head.replace(
      "first();\n  audit();\n  second();",
      "second();\n  audit();\n  first();",
    ),
  );
  assert.equal(swapped.exitCode, 1, swapped.output);
  assert.equal(swapped.output.match(/\[block without call site\]/g)?.length, 2);
});

test("an awaited object destructuring declaration is one call site", (t) => {
  const { exitCode, output } = steps(
    t,
    `export async function extract(options) {
${STEPS_BODY}  return { second };
}
`,
    STEPS_HEAD.replace(
      "const second = extract(options);",
      "let { second } = await extract({ ...options });",
    ),
  );
  passes(output, exitCode);
  assert.match(output, /\[added call site\]/);
});

for (const duplicate of [false, true]) {
  test(
    duplicate
      ? "duplicate block selections across pairs are rejected"
      : "overlapping block selections in one pair are rejected",
    (t) => {
      const f = fixture(t, {
        "cli.mjs": "function run() { prepare(); audit(); finish(); }\n",
      });
      const first = {
        symbol: "run",
        first: "prepare();",
        last: "audit();",
      };
      const second = { symbol: "run", first: "audit();", last: "finish();" };
      f.write(
        duplicate
          ? {
              "cli.mjs":
                'import { first } from "./first.mjs";\nimport { second } from "./second.mjs";\nfunction run() { first(); second(); finish(); }\n',
              "first.mjs": "export function first() { prepare(); audit(); }\n",
              "second.mjs":
                "export function second() { prepare(); audit(); }\n",
            }
          : {
              "cli.mjs":
                'import { first, second } from "./extract.mjs";\nfunction run() { first(); second(); }\n',
              "extract.mjs":
                "export function first() { prepare(); audit(); }\nexport function second() { audit(); finish(); }\n",
            },
      );
      const pairs = duplicate
        ? [
            pair("cli.mjs", "first.mjs", { blocks: [first] }),
            pair("cli.mjs", "second.mjs", { blocks: [first] }),
          ]
        : [pair("cli.mjs", "extract.mjs", { blocks: [first, second] })];
      assert.throws(
        () => prove(f, pairs),
        /overlapping --block selections in run in cli\.mjs/,
      );
    },
  );
}

test("a parenthesized destructuring assignment in an initializer is one call site", (t) => {
  const locals = `  let task = options.task;
  let commands = options.commands;
`;
  const base = `async function run(options) {
${locals}  const reviewPullRequest = options.reviewPullRequest;
  return { task, commands, reviewPullRequest };
}
`;
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": `import { resolveReviewPullRequest } from "./extract.mjs";
async function run(options) {
${locals}  let reviewPullRequest = ({ task, commands } = await resolveReviewPullRequest({ options, task, commands })).reviewPullRequest;
  return { task, commands, reviewPullRequest };
}
`,
    "extract.mjs": `export async function resolveReviewPullRequest({ options, task, commands }) {
  const reviewPullRequest = options.reviewPullRequest;
  return { task, commands, reviewPullRequest };
}
`,
  });
  const anchor = "const reviewPullRequest = options.reviewPullRequest;";
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "extract.mjs", {
      blocks: [{ symbol: "run", first: anchor, last: anchor }],
    }),
  ]);
  passes(output, exitCode);
  assert.match(output, /\[added call site\]/);
});
