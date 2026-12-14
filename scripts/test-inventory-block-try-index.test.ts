// --block with `try[N]` (`runJob > try[2]`, `Job.run > try[1] > catch`): the Nth
// of the several `try` statements of a body, for a top-level function and for a
// class method alike. Without an index a body with several is still an error.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";
import type { BlockSpec } from "./test-inventory-block.ts";

type Kind = "function" | "method";
type Calls = { failed?: string; finish?: string; done?: string };

/** The function or method; each part is its own statement, or its call. */
function source(kind: Kind, calls: Calls = {}, imports = "") {
  const [indent, stage] =
    kind === "method" ? ["    ", "this.stage"] : ["  ", "stage"];
  const inner = [
    ...(kind === "method" ? [] : ['let stage = "x";']),
    "try {",
    '  log("start");',
    "} catch (error) {",
    `  ${calls.failed ?? 'log("failed", error);'}`,
    "  throw error;",
    "}",
    "try {",
    `  ${calls.finish ?? `log("finish", ${stage});`}`,
    "} finally {",
    `  ${calls.done ?? 'log("done");'}`,
    "}",
  ]
    .map((line) => `${indent}${line}\n`)
    .join("");
  const text =
    kind === "method"
      ? `export class Job {\n  async run(options, log) {\n${inner}  }\n}\n`
      : `export async function runJob(options, log) {\n${inner}}\n`;
  return imports === "" ? text : `${imports}\n${text}`;
}

const SYMBOL = { function: "runJob", method: "Job.run" } as const;
const PARTS = {
  failed: {
    spec: {
      within: "catch",
      index: 1,
      first: 'log("failed"',
      last: 'log("failed"',
    },
    call: "failed(log, error);",
    module:
      'export function failed(log, error) {\n  log("failed", error);\n}\n',
    path: "try[1] > catch",
  },
  finish: {
    spec: {
      within: "try",
      index: 2,
      first: 'log("finish"',
      last: 'log("finish"',
    },
    call: "finish(this, log);",
    module:
      'export function finish(runner, log) {\n  log("finish", runner.stage);\n}\n',
    path: "try[2]",
  },
  done: {
    spec: {
      within: "finally",
      index: 2,
      first: 'log("done"',
      last: 'log("done"',
    },
    call: "done(log);",
    module: 'export function done(log) {\n  log("done");\n}\n',
    path: "try[2] > finally",
  },
} as const;

/** What a part's call, module and rename look like for a kind. */
function part(kind: Kind, name: keyof typeof PARTS) {
  const found = PARTS[name];
  const method = kind === "method";
  const own = name === "finish";
  return {
    ...found,
    // A function has no `this`: its part reads `stage` itself.
    call: own && !method ? "finish(stage, log);" : found.call,
    module:
      own && !method
        ? found.module
            .replace("runner, log", "stage, log")
            .replace("runner.stage", "stage")
        : found.module,
    renames: own && method ? [{ from: "this", to: "runner" }] : [],
    import: `import { ${name} } from "./m.mjs";\n`,
  };
}

function proveParts(
  t: test.TestContext,
  kind: Kind,
  head: string,
  module: string,
  blocks: Omit<BlockSpec, "symbol">[],
  renames: { from: string; to: string }[] = [],
  base = source(kind),
) {
  const f = fixture(t, { "cli.mjs": base });
  f.write({ "cli.mjs": head, "m.mjs": module });
  return prove(f, [
    pair("cli.mjs", "m.mjs", {
      blocks: blocks.map((spec) => ({ symbol: SYMBOL[kind], ...spec })),
      renames,
    }),
  ]);
}

for (const kind of ["function", "method"] as const) {
  for (const name of ["failed", "finish", "done"] as const) {
    test(`${SYMBOL[kind]}: ${PARTS[name].path} moves, the other try statement stays`, (t) => {
      const p = part(kind, name);
      const { exitCode, output } = proveParts(
        t,
        kind,
        source(kind, { [name]: p.call }, p.import),
        p.module,
        [p.spec],
        p.renames,
      );
      passes(output, exitCode, p.renames.length);
      assert.match(
        output,
        new RegExp(
          `block ${SYMBOL[kind].replace(".", "\\.")} > ${p.path.replaceAll("[", "\\[").replaceAll("]", "\\]")}: `,
        ),
      );
      assert.match(output, /\[added call site\]/);
    });
  }

  test(`${SYMBOL[kind]}: the call in the other try statement, or a changed statement, fails`, (t) => {
    const p = part(kind, "done");
    const wrong = proveParts(
      t,
      kind,
      // `done` moved from the first try's catch instead: not the selected block.
      source(kind, { failed: p.call }, p.import),
      p.module,
      [p.spec],
    );
    assert.equal(wrong.exitCode, 1, wrong.output);
    const changed = proveParts(
      t,
      kind,
      source(kind, { done: p.call }, p.import),
      p.module.replace('"done"', '"finished"'),
      [p.spec],
    );
    assert.equal(changed.exitCode, 1, changed.output);
    const fewer = proveParts(
      t,
      kind,
      source(kind, { done: p.call }, p.import).replace(
        /(\n\s*try \{\n\s*log\("start"\);\n\s*\} catch \(error\) \{\n\s*log\("failed", error\);\n\s*throw error;\n\s*\})/,
        "",
      ),
      p.module,
      [p.spec],
    );
    assert.equal(fewer.exitCode, 1, fewer.output);
  });

  test(`${SYMBOL[kind]}: a body with several try statements needs an index, and names the lines`, (t) => {
    const base = source(kind);
    const at = base
      .split("\n")
      .flatMap((line, i) => (/^\s*try \{$/.test(line) ? [i + 1] : []))
      .join(", ");
    const named = (path: Omit<BlockSpec, "symbol">) =>
      assert.throws(
        () => proveParts(t, kind, base, "", [path]),
        new RegExp(
          `has 2 try statements; a nested --block needs a body with one \\(try statements at lines ${at}; select one with \`try\\[N\\]\`, N from 1 to 2\\)`,
        ),
      );
    named({ within: "try", first: 'log("start"', last: 'log("start"' });
    named({ within: "finally", first: 'log("done"', last: 'log("done"' });
    assert.throws(
      () =>
        proveParts(t, kind, base, "", [
          { within: "try", index: 3, first: "x", last: "x" },
        ]),
      /has 2 try statements \(lines \d+, \d+\); try\[3\] selects none of them/,
    );
  });
}

test("try[1] on a body with one try is the try the unindexed path names; try[2] is out of range", (t) => {
  const base =
    "export function runJob(log) {\n  try {\n    log(1);\n  } finally {\n    log(2);\n  }\n}\n";
  const head = `import { two } from "./m.mjs";\n\n${base.replace("log(2);", "two(log);")}`;
  const module = "export function two(log) {\n  log(2);\n}\n";
  const run = (index: number | undefined) =>
    proveParts(
      t,
      "function",
      head,
      module,
      [
        {
          within: "finally",
          ...(index === undefined ? {} : { index }),
          first: "log(2)",
          last: "log(2)",
        },
      ],
      [],
      base,
    );
  passes(run(undefined).output, 0);
  passes(run(1).output, 0);
  assert.throws(
    () => run(2),
    /has 1 try statement \(line 2\); try\[2\] selects none of them/,
  );
});

test("the paths of try[N] are try[N], try[N] > catch and try[N] > finally, from 1", () => {
  const run = (path: string) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./test-inventory.ts", import.meta.url)),
        ...["--pair", "a=b", "--block", `runJob > ${path}: x`],
      ],
      { encoding: "utf8" },
    );
  for (const path of [
    "try[0]",
    "try[1] > try",
    "try[1] > catch > x",
    "try[a]",
  ]) {
    assert.match(
      run(path).stderr,
      /is not a statement list; the paths are .*`runJob > try\[N\]`, `runJob > try\[N\] > catch` and `runJob > try\[N\] > finally` select the Nth of several try statements/,
      path,
    );
  }
  // A top-level function takes the indexed `catch`, but still not a bare one.
  assert.doesNotMatch(run("try[2] > catch").stderr, /is not a statement list/);
  assert.match(run("catch").stderr, /is not a statement list/);
});

test("blocks of two different try statements of one function are refused", (t) => {
  const f = part("function", "failed");
  const g = part("function", "done");
  assert.throws(
    () =>
      proveParts(t, "function", source("function"), f.module, [f.spec, g.spec]),
    /take different try statements \(try\[1\] and try\[2\]\)/,
  );
});

test("the command line takes try[N]", (t) => {
  const p = part("method", "finish");
  const f = fixture(t, { "cli.mjs": source("method") });
  f.write({
    "cli.mjs": source("method", { finish: p.call }, p.import),
    "m.mjs": p.module,
  });
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./test-inventory.ts", import.meta.url)),
      ...["--base", "HEAD", "--pair", "cli.mjs=m.mjs"],
      ...["--block", 'Job.run > try[2]: log("finish"'],
      ...["--rename", "this=runner"],
    ],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lastLine(result.stdout), "RESULT: PASS (1 advisory)");
});
