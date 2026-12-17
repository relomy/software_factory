// Hardening of the --block proof (#414): a `{` after an operator opens an object
// literal, not a block, so a renamed shorthand property is caught; a block read
// as an object stays a (safe) false failure, pinned; and the parameter scan of a
// bare-parameter arrow head does not read the first call in its body as a list.
import assert from "node:assert/strict";
import test from "node:test";
import { lex } from "./test-inventory-lexer.ts";
import { groupStatements } from "./test-inventory-source.ts";
import { parameters, unsafeDefaults } from "./test-inventory-block-wrapper.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const base = (statement: string) => `export async function executeRun(options) {
  const label = options.label;
  const stateDirectory = options.dir;
  ${statement}
  console.log(label, cache);
  return cache;
}
`;
const HEAD = `import { extract } from "./extract.mjs";

export async function executeRun(options) {
  const label = options.label;
  extract(options);
  console.log(label, cache);
  return cache;
}
`;
const module = (statement: string) => `export function extract(options) {
  const dir = options.dir;
  ${statement}
}
`;
const BLOCK = {
  symbol: "executeRun",
  first: "const stateDirectory = options.dir;",
  last: "cache",
};
const RENAME = [{ from: "stateDirectory", to: "dir" }];

function proveRename(
  t: test.TestContext,
  source: string,
  moved: string,
  block = BLOCK,
) {
  const f = fixture(t, { "cli.mjs": base(source) });
  f.write({ "cli.mjs": HEAD, "extract.mjs": module(moved) });
  return prove(f, [
    pair("cli.mjs", "extract.mjs", { blocks: [block], renames: RENAME }),
  ]);
}

// A `{` after each of these opens an object literal.
const AFTER = [
  "cache ??= {S};",
  "cache ||= {S};",
  "cache &&= {S};",
  "cache = ok === {S};",
  "cache = ok !== {S};",
  "cache = ok < {S};",
  "cache = ok + {S};",
  "cache = ok * {S};",
  "cache = !{S};",
  "cache = ok ? {S} : null;",
];

for (const template of AFTER) {
  const at = (inside: string) => template.replace("{S}", inside);
  test(`a renamed shorthand property fails after an operator: ${template}`, (t) => {
    const { exitCode, output } = proveRename(
      t,
      at("{ stateDirectory }"),
      at("{ dir }"),
      { ...BLOCK, last: template.slice(0, template.indexOf("{")).trim() },
    );
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
  });
  test(`the same property keeps its key and passes: ${template}`, (t) => {
    const { exitCode, output } = proveRename(
      t,
      at("{ stateDirectory }"),
      at("{ stateDirectory: dir }"),
      { ...BLOCK, last: template.slice(0, template.indexOf("{")).trim() },
    );
    passes(output, exitCode, 1);
  });
}

test("the ticket reproduction: cache ??= { stateDirectory } read as { dir } is a FAIL", (t) => {
  const { exitCode, output } = proveRename(
    t,
    "cache ??= { stateDirectory };",
    "cache ??= { dir };",
    { ...BLOCK, last: "cache ??=" },
  );
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
});

test("a block after a case label is read as an object: a false FAIL, never a false pass", (t) => {
  const source = "switch (kind) { case 1: { stateDirectory = 1; } }";
  const { exitCode, output } = proveRename(
    t,
    source,
    "switch (kind) { case 1: { dir = 1; } }",
    { ...BLOCK, last: "switch (kind)" },
  );
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
});

const statementOf = (text: string) => {
  const statement = groupStatements(lex(text, "head.mjs"), text).statements[0];
  assert.ok(statement);
  return statement;
};

test("a bare-parameter arrow head has that parameter and no parameter list", () => {
  const head = statementOf(
    "const extract = options => {\n  audit(a = b());\n  return options;\n};\n",
  );
  assert.deepEqual([...parameters(head)], ["options"]);
  assert.deepEqual(unsafeDefaults(head), []);
});

test("an async bare-parameter arrow head is read the same way", () => {
  const head = statementOf(
    "const extract = async options => {\n  audit(a = b());\n};\n",
  );
  assert.deepEqual([...parameters(head)], ["options"]);
  assert.deepEqual(unsafeDefaults(head), []);
});

test("a parenthesised list is still read, including an arrow inside a default", () => {
  const head = statementOf(
    "function extract(options, load = x => audit(x)) {\n  return options;\n}\n",
  );
  assert.deepEqual([...parameters(head)], ["options", "load"]);
  assert.equal(unsafeDefaults(head).length, 1);
  const arrow = statementOf(
    "const extract = (options, load = audit()) => {\n  return options;\n};\n",
  );
  assert.equal(unsafeDefaults(arrow).length, 1);
});

// A comment is no token a shorthand property or an opening `{` can be read
// from: the scan looks past it (#433).
const RENAME_BLOCK = { ...BLOCK, last: "cache =" };
const COMMENTED = [
  ["after the opener", "cache = {\n  // c\n  stateDirectory };"],
  ["after a comma", "cache = { a: 1,\n  // c\n  stateDirectory };"],
  ["before the closer", "cache = { a: 1, stateDirectory // c\n};"],
  ["as a block comment", "cache = { a: 1, /* c */ stateDirectory };"],
] as const;

for (const [where, source] of COMMENTED) {
  test(`a renamed shorthand property fails with a comment ${where}`, (t) => {
    const { exitCode, output } = proveRename(
      t,
      source,
      source.replace("stateDirectory", "dir"),
      RENAME_BLOCK,
    );
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
  });
  test(`the same property keeps its key and passes with a comment ${where}`, (t) => {
    const { exitCode, output } = proveRename(
      t,
      source,
      source.replace("stateDirectory", "stateDirectory: dir"),
      RENAME_BLOCK,
    );
    passes(output, exitCode, 1);
  });
}

test("a comment elsewhere in the statement changes nothing", (t) => {
  const source = "cache = { a: 1, stateDirectory }; // c";
  const { exitCode, output } = proveRename(
    t,
    source,
    source.replace("stateDirectory", "stateDirectory: dir"),
    RENAME_BLOCK,
  );
  passes(output, exitCode, 1);
});

test("a comment between a block's head and its `{` leaves the block a block", (t) => {
  const source = "if (ok) // c\n  { stateDirectory = 1; }";
  const { exitCode, output } = proveRename(
    t,
    source,
    source.replace("stateDirectory", "dir"),
    { ...BLOCK, last: "if (ok)" },
  );
  passes(output, exitCode, 1);
});
