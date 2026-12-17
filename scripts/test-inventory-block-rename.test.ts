// --rename declares what a block reads differently once it is a function. It
// must not be able to hide a real change: it cannot alias an existing name,
// cannot touch a property, and every rename it applies is printed.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSubstitution } from "./test-inventory-block.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const BASE = `export async function executeRun(options) {
  let pull;
  if (options.pull !== undefined) {
    pull = options.pull;
    notify({ pull: pull, issue: options.issue });
  }
  return options.issue;
}
`;
const HEAD = `import { admit } from "./admit.mjs";

export async function executeRun(options) {
  const admitted = admit(options);
  return options.issue;
}
`;
const MODULE = `export function admit(options) {
  let pr;
  if (options.pull !== undefined) {
    pr = options.pull;
    notify({ pull: pr, issue: options.issue });
  }
  return { pr };
}
`;
const BLOCK = {
  symbol: "executeRun",
  first: "let pull;",
  last: "if (options.pull !== undefined)",
};

function admit(
  t: test.TestContext,
  renames: { from: string; to: string }[],
  module = MODULE,
) {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": HEAD, "admit.mjs": module });
  return prove(f, [pair("cli.mjs", "admit.mjs", { blocks: [BLOCK], renames })]);
}

const PULL = [{ from: "pull", to: "pr" }];

test("an undotted rename changes bindings and references, not properties or keys, and is printed with its count", (t) => {
  const { exitCode, output } = admit(t, PULL);
  passes(output, exitCode, 1);
  assert.match(output, /\[applied rename\] pull -> pr \(3 occurrences\)/);
});

test("a rename that would rewrite a property fails: the head reads options.pr", (t) => {
  const module = MODULE.replaceAll("options.pull", "options.pr").replace(
    "{ pull: pr,",
    "{ pr: pr,",
  );
  const result = admit(t, PULL, module);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(lastLine(result.output)!, /^RESULT: FAIL \(exit 1\)/);
  assert.match(result.output, /options\.pull/);
});

test("a rename that would rewrite an object key fails", (t) => {
  const base = `export function run(options) {
  let pull;
  if (ready) {
    notify({ pull: pull });
  }
  return options.issue;
}
`;
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": `import { admit } from "./admit.mjs";

export function run(options) {
  const admitted = admit(ready);
  return options.issue;
}
`,
    "admit.mjs": `export function admit(ready) {
  let pr;
  if (ready) {
    notify({ pr: pr });
  }
  return { pr };
}
`,
  });
  const result = prove(f, [
    pair("cli.mjs", "admit.mjs", {
      blocks: [{ symbol: "run", first: "let pull;", last: "if (ready)" }],
      renames: PULL,
    }),
  ]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /notify\(\{ pull: pull \}\)|pull: pull/);
});

test("a rename cannot alias a name the block already uses", (t) => {
  assert.throws(
    () => admit(t, [{ from: "options.pull", to: "options.issue" }]),
    /--rename options\.pull=options\.issue: options\.issue already occurs in the block/,
  );
  assert.throws(
    () => admit(t, [{ from: "pull", to: "options" }]),
    /--rename pull=options: options already occurs in the block/,
  );
});

const PATHS_BASE = `export async function executeRun(options) {
  const count = options.values.length;
  const first = options.values[0];
  return count + first;
}
`;
const PATHS_HEAD = `import { extract } from "./extract.mjs";

export async function executeRun(options) {
  const { count, first } = extract(options.values);
  return count + first;
}
`;
const PATHS_MODULE = `export function extract(values) {
  const count = values.length;
  const first = values[0];
  return { count, first };
}
`;
const PATHS_BLOCK = {
  symbol: "executeRun",
  first: "const count",
  last: "const first",
};

function paths(t: test.TestContext, base: string, from: string) {
  const f = fixture(t, { "cli.mjs": base });
  f.write({ "cli.mjs": PATHS_HEAD, "extract.mjs": PATHS_MODULE });
  return prove(f, [
    pair("cli.mjs", "extract.mjs", {
      blocks: [PATHS_BLOCK],
      renames: [{ from, to: "values" }],
    }),
  ]);
}

test("a dotted rename replaces a whole member-expression path and keeps the rest of it", (t) => {
  const { exitCode, output } = paths(t, PATHS_BASE, "options.values");
  passes(output, exitCode, 1);
  assert.match(
    output,
    /\[applied rename\] options\.values -> values \(2 occurrences\)/,
  );
});

test("a dotted rename does not match the tail of a longer path", (t) => {
  assert.throws(
    () =>
      paths(
        t,
        PATHS_BASE.replaceAll("options.values", "other.options.values"),
        "options.values",
      ),
    /--rename options\.values matches nothing in the block/,
  );
  assert.throws(
    () => paths(t, PATHS_BASE, "options.val"),
    /--rename options\.val matches nothing in the block/,
  );
});

test("a rename takes an identifier or a dotted path on each side", () => {
  assert.deepEqual(parseSubstitution("options.values=values"), {
    from: "options.values",
    to: "values",
  });
  for (const bad of [
    "options",
    "a b=c",
    "a=b c",
    "a=",
    "=b",
    "a()=b",
    "a=b.c.",
  ]) {
    assert.throws(() => parseSubstitution(bad), /--rename takes <from>=<to>/);
  }
});

test("two renames may not share a <to>, and a <to> may not be another rename's <from>", (t) => {
  assert.throws(
    () =>
      admit(t, [
        { from: "pull", to: "z" },
        { from: "issue", to: "z" },
      ]),
    /--rename pull=z and --rename issue=z share <to> z/,
  );
  assert.throws(
    () =>
      admit(t, [
        { from: "pull", to: "issue" },
        { from: "issue", to: "x" },
      ]),
    /--rename pull=issue: issue is also the <from> of --rename issue=x/,
  );
});

const SHORT_BASE = `export async function run(options, hostAccess, stateDirectory) {
  let seen;
  if (ready) {
    seen = go({ stateDirectory, hostAccess });
  }
  return seen;
}
`;
const SHORT_HEAD = `import { admit } from "./admit.mjs";

export async function run(options, hostAccess, stateDirectory) {
  const admitted = admit(ready, stateDirectory, hostAccess);
  return seen;
}
`;
const shortModule = (
  object: string,
) => `export function admit(ready, dir, hostAccess) {
  let seen;
  if (ready) {
    seen = go(${object});
  }
  return { seen };
}
`;

function shorthand(
  t: test.TestContext,
  renames: { from: string; to: string }[],
  object = "{ stateDirectory: dir, hostAccess }",
) {
  const f = fixture(t, { "cli.mjs": SHORT_BASE });
  f.write({ "cli.mjs": SHORT_HEAD, "admit.mjs": shortModule(object) });
  return prove(f, [
    pair("cli.mjs", "admit.mjs", {
      blocks: [{ symbol: "run", first: "let seen;", last: "if (ready)" }],
      renames,
    }),
  ]);
}

test("a shorthand object key is a name: a <to> equal to it collides", (t) => {
  assert.throws(
    () => shorthand(t, [{ from: "hostAccess", to: "stateDirectory" }]),
    /--rename hostAccess=stateDirectory: stateDirectory already occurs in the block/,
  );
});

test("a shorthand object key is matchable and keeps its key", (t) => {
  const renames = [{ from: "stateDirectory", to: "dir" }];
  const { exitCode, output } = shorthand(t, renames);
  passes(output, exitCode, 1);
  assert.match(
    output,
    /\[applied rename\] stateDirectory -> dir \(1 occurrence\)/,
  );
  const wrongKey = shorthand(t, renames, "{ dir, hostAccess }");
  assert.equal(wrongKey.exitCode, 1, wrongKey.output);
  assert.match(wrongKey.output, /stateDirectory/);
});

test("a rename in a block body is not mistaken for a shorthand", (t) => {
  const { exitCode, output } = admit(t, PULL);
  passes(output, exitCode, 1);
  assert.match(output, /pull -> pr \(3 occurrences\)/);
});
