// A seam or split moves some of a base file and leaves the rest in place. The
// rest, and the tests that stay or move, are checked as strictly as the moved code.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const CLI = `import { helper } from "./helper.mjs";
import { render } from "./render.mjs";
import "./side.mjs";

const USAGE = "usage: cli [--issue <n>]";

function parseOptions(args) {
  return args.length;
}

function validateRouteFlagUsage(options) {
  return options;
}

function prepareReview() {
  return render();
}

export async function main(args) {
  const options = parseOptions(args);
  validateRouteFlagUsage(options);
  prepareReview();
  console.log(USAGE);
  return helper(options);
}
`;

const OPTIONS_MODULE = `export function parseOptions(args) {
  return args.length;
}

export function validateRouteFlagUsage(options) {
  return options;
}
`;

const REMAINDER = `import { helper } from "./helper.mjs";
import { render } from "./render.mjs";
import "./side.mjs";
import { parseOptions, validateRouteFlagUsage } from "./cli-options.ts";

const USAGE = "usage: cli [--issue <n>]";

function prepareReview() {
  return render();
}

export async function main(args) {
  const options = parseOptions(args);
  validateRouteFlagUsage(options);
  prepareReview();
  console.log(USAGE);
  return helper(options);
}
`;

function seam(t: test.TestContext, remainder: string) {
  const f = fixture(t, { "cli.mjs": CLI });
  f.write({ "cli.mjs": remainder, "cli-options.ts": OPTIONS_MODULE });
  return prove(f, [
    pair("cli.mjs", "cli-options.ts", {
      symbols: ["parseOptions", "validateRouteFlagUsage"],
    }),
  ]);
}

test("a seam whose remainder is untouched passes, with the import back listed", (t) => {
  const { exitCode, output } = seam(t, REMAINDER);
  passes(output, exitCode);
  assert.match(output, /remainder of cli\.mjs/);
});

test("the remainder must import a moved symbol from its paired module", (t) => {
  const { exitCode, output } = seam(
    t,
    REMAINDER.replace("./cli-options.ts", "./unpaired.ts"),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import specifier edit\].*unpaired/);
});

test("a moved function must import a retained dependency from its original module", (t) => {
  const f = fixture(t, {
    "cli.mjs": "export function helper() {}\nfunction moved() { helper(); }\n",
  });
  const pairs = [pair("cli.mjs", "moved.ts", { symbols: ["moved"] })];
  const write = (from: string) =>
    f.write({
      "cli.mjs": "export function helper() {}\n",
      "moved.ts": `import { helper } from "${from}";\nexport function moved() { helper(); }\n`,
    });
  write("./unpaired.ts");
  const changed = prove(f, pairs);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /\[import specifier edit\].*unpaired/);
  write("./cli.mjs");
  const kept = prove(f, pairs);
  passes(kept.output, kept.exitCode);
});

const PLANTED: [string, (text: string) => string, RegExp][] = [
  [
    "a changed call site",
    (s) => s.replace("parseOptions(args)", "parseOptions(args.slice(1))"),
    /\+ cli\.mjs:\d+: .*args\.slice\(1\)/,
  ],
  [
    "a deleted call",
    (s) => s.replace("  validateRouteFlagUsage(options);\n", ""),
    /- cli\.mjs:\d+: {3}validateRouteFlagUsage\(options\);/,
  ],
  [
    "a changed usage literal",
    (s) => s.replace("[--issue <n>]", "[--issue <id>]"),
    /\[usage string edit\]/,
  ],
  [
    "a deleted import that is still used",
    (s) => s.replace('import { helper } from "./helper.mjs";\n', ""),
    /\[import removed \(still used\)\]/,
  ],
  [
    "a deleted side-effect import",
    (s) => s.replace('import "./side.mjs";\n', ""),
    /\[import removed\] \.\/side\.mjs/,
  ],
  [
    "a deleted whole function",
    (s) =>
      s.replace(
        /function prepareReview\(\) \{\n {2}return render\(\);\n\}\n\n/,
        "",
      ),
    /- cli\.mjs:\d+: function prepareReview\(\) \{/,
  ],
];

for (const [name, edit, expected] of PLANTED) {
  test(`${name} in the remainder of a seam is reported`, (t) => {
    const { exitCode, output } = seam(t, edit(REMAINDER));
    assert.equal(exitCode, 1, output);
    assert.match(output, expected);
    assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\): move proof: /);
  });
}

test("an import dropped from the remainder because nothing uses it any more is tolerated", (t) => {
  const f = fixture(t, {
    "cli.mjs":
      'import { only } from "./only.mjs";\n\nfunction a() {\n  return only();\n}\n\nfunction b() {}\n',
  });
  f.write({
    "cli.mjs": "function b() {}\n",
    "a.ts":
      'import { only } from "./only.mjs";\n\nexport function a() {\n  return only();\n}\n',
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "a.ts", { symbols: ["a"] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /1 removed import/);
});

const SPLIT = `import assert from "node:assert/strict";
import test from "node:test";

for (const provider of ["codex", "claude"]) {
  test(\`\${provider}: resolves the alias\`, () => {
    assert.ok(provider);
  });
}

test("stays", () => {
  assert.ok(1);
  assert.ok(2);
});

test("moves", () => {
  assert.ok(3);
});
`;

function split(t: test.TestContext, remainder: string, moved: string) {
  const f = fixture(t, { "all.test.mjs": SPLIT });
  f.write({ "all.test.mjs": remainder, "moved.test.ts": moved });
  return prove(f, [
    pair("all.test.mjs", "moved.test.ts", {
      tests: ["${provider}: resolves the alias", "moves"],
    }),
  ]);
}

const MOVED = `import assert from "node:assert/strict";
import test from "node:test";

for (const provider of ["codex", "claude"]) {
  test(\`\${provider}: resolves the alias\`, () => {
    assert.ok(provider);
  });
}

test("moves", () => {
  assert.ok(3);
});
`;

const KEPT = `import assert from "node:assert/strict";
import test from "node:test";

test("stays", () => {
  assert.ok(1);
  assert.ok(2);
});
`;

test("a top-level loop of tests is selected by its title as written and accounted for", (t) => {
  const { exitCode, output } = split(t, KEPT, MOVED);
  passes(output, exitCode);
});

test("a loop of tests left in no head file is reported", (t) => {
  const { exitCode, output } = split(
    t,
    KEPT,
    MOVED.replace(/for [^]*?\n}\n\n/, ""),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\$\{provider\}: resolves the alias/);
});

test("a loop of tests in the remainder and in a head file is reported", (t) => {
  const { exitCode, output } = split(t, SPLIT, MOVED);
  assert.equal(exitCode, 1, output);
  assert.match(output, /appears in more than one head file/);
});

test("a deleted assert in the remainder of a split test file is reported", (t) => {
  const { exitCode, output } = split(
    t,
    KEPT.replace("  assert.ok(2);\n", ""),
    MOVED,
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /- all\.test\.mjs:\d+: {3}assert\.ok\(2\);/);
});

test("a base file deleted after all its tests moved needs no remainder", (t) => {
  const f = fixture(t, {
    "all.test.mjs": 'import test from "node:test";\n\ntest("one", () => {});\n',
  });
  f.remove("all.test.mjs");
  f.write({
    "x.test.ts": 'import test from "node:test";\n\ntest("one", () => {});\n',
  });
  const { exitCode, output } = prove(f, [
    pair("all.test.mjs", "x.test.ts", { tests: ["one"] }),
  ]);
  passes(output, exitCode);
});

test("a deleted base file that still had code in it is reported", (t) => {
  const f = fixture(t, {
    "all.test.mjs":
      'import test from "node:test";\n\nfunction helper() {}\n\ntest("one", () => {});\n',
  });
  f.remove("all.test.mjs");
  f.write({
    "x.test.ts": 'import test from "node:test";\n\ntest("one", () => {});\n',
  });
  const { exitCode, output } = prove(f, [
    pair("all.test.mjs", "x.test.ts", { tests: ["one"] }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /- all\.test\.mjs:3: function helper/);
});
