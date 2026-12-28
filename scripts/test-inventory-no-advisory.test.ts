// `--no-advisory`: a pure move passes only as a bare PASS, so any advisory fails.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const BASE = "function f() {\n  return g();\n}\n";
const ADVISORY = "export const run = (value: string) => f(value) + 1;\n";

const RENAME_BASE = `export async function executeRun(options) {
  let pull;
  if (options.pull !== undefined) {
    pull = options.pull;
  }
  return options.issue;
}
`;
const RENAME_HEAD = `import { admit } from "./admit.mjs";

export async function executeRun(options) {
  const admitted = admit(options);
  return options.issue;
}
`;
const RENAME_MODULE = `export function admit(options) {
  let pr;
  if (options.pull !== undefined) {
    pr = options.pull;
  }
  return { pr };
}
`;
const BLOCK = {
  symbol: "executeRun",
  first: "let pull;",
  last: "if (options.pull !== undefined)",
};

test("a clean move passes with --no-advisory", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({ "b.ts": `export ${BASE}` });
  const result = prove(f, [pair("a.mjs", "b.ts")], [], { noAdvisory: true });
  passes(result.output, result.exitCode);
});

test("a runtime difference after --strip-types fails with --no-advisory and passes without it", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f(value);\n" });
  f.write({ "a.mjs": "", "a.ts": ADVISORY });
  const strip = { stripTypes: true };
  const lenient = prove(f, [pair("a.mjs", "a.ts")], [], strip);
  passes(lenient.output, lenient.exitCode, 1);
  const strict = prove(f, [pair("a.mjs", "a.ts")], [], {
    ...strip,
    noAdvisory: true,
  });
  assert.equal(strict.exitCode, 1, strict.output);
  assert.equal(lastLine(strict.output), "RESULT: FAIL (exit 1): 1 advisory");
  assert.match(strict.output, /advisory, not a gate/);
});

test("a declared --rename is an advisory, so --no-advisory fails it", (t) => {
  const f = fixture(t, { "cli.mjs": RENAME_BASE });
  f.write({ "cli.mjs": RENAME_HEAD, "admit.mjs": RENAME_MODULE });
  const spec = pair("cli.mjs", "admit.mjs", {
    blocks: [BLOCK],
    renames: [{ from: "pull", to: "pr" }],
  });
  const lenient = prove(f, [spec]);
  passes(lenient.output, lenient.exitCode, 1);
  const strict = prove(f, [spec], [], { noAdvisory: true });
  assert.equal(strict.exitCode, 1, strict.output);
  assert.equal(lastLine(strict.output), "RESULT: FAIL (exit 1): 1 advisory");
});

test("the command line takes --no-advisory and documents it in the usage", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f(value);\n" });
  f.write({ "a.mjs": "", "a.ts": ADVISORY });
  const cli = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [
        cli,
        "--base",
        "HEAD",
        "--pair",
        "a.mjs=a.ts",
        "--strip-types",
        ...flags,
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  assert.equal(run().status, 0);
  const strict = run("--no-advisory");
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.equal(lastLine(strict.stdout), "RESULT: FAIL (exit 1): 1 advisory");
  const help = spawnSync(process.execPath, [cli, "--help"], {
    encoding: "utf8",
  });
  assert.match(help.stdout, /--no-advisory fail on any advisory/);
});
