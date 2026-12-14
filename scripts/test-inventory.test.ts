import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fixtureRepo,
  testFile,
  type Fixture,
} from "./test-inventory-fixture.ts";
import { SUITE_GLOBS, runTestInventory } from "./test-inventory-run.ts";
import { git, withBaseWorktree } from "./test-inventory-worktree.ts";

function compare(f: Fixture, patterns: string[], pureMove = false) {
  return runTestInventory({ cwd: f.root, baseRef: "HEAD", patterns, pureMove });
}

function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo(base);
  t.after(() => f.dispose());
  return f;
}

test("no difference when tests move to another file or a file is renamed .mjs to .ts", (t) => {
  const f = fixture(t, {
    "a.test.mjs": testFile("one", "two"),
    "b.test.mjs": testFile("three"),
  });
  f.write({
    "a.test.mjs": testFile("one"),
    "b.test.mjs": testFile("three", "two"),
  });
  assert.equal(compare(f, ["*.test.mjs"]).exitCode, 0);
  f.move("a.test.mjs", "a.test.ts");
  const result = compare(f, ["a.test.mjs", "a.test.ts", "b.test.mjs"]);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /base HEAD: 3 tests/);
  assert.match(result.output, /head working tree: 3 tests/);
  assert.equal(result.output.trimEnd().split("\n").at(-1), "RESULT: PASS");
});

test("one file at base may become several at head", (t) => {
  const f = fixture(t, { "all.test.mjs": testFile("one", "two") });
  f.remove("all.test.mjs");
  f.write({ "x.test.mjs": testFile("one"), "y.test.mjs": testFile("two") });
  assert.equal(
    compare(f, ["all.test.mjs", "x.test.mjs", "y.test.mjs"]).exitCode,
    0,
  );
});

test("a pattern matching no file at base or head, or a scope with no tests, is an error", (t) => {
  const f = fixture(t, { "a.test.mjs": testFile("one") });
  assert.throws(
    () => compare(f, ["a.test.mjs", "typo.test.mjs"]),
    /typo\.test\.mjs matches no file at base or head/,
  );
  f.write({ "notes.md": "text\n" });
  assert.throws(() => compare(f, ["notes.md"]), /no tests in scope/);
});

test("reports a dropped test, a renamed test, a skip, a todo and a removed duplicate", (t) => {
  const f = fixture(t, {
    "a.test.mjs": `import test from "node:test";
test("dropped", () => {});
test("renamed", () => {});
test("skipped", () => {});
test("todo", () => {});
test("dup", () => {});
test("dup", () => {});
`,
  });
  f.write({
    "a.test.mjs": `import test from "node:test";
test("renamed again", () => {});
test("skipped", { skip: true }, () => {});
test("todo", { todo: true }, () => {});
test("dup", () => {});
`,
  });
  const { exitCode, output } = compare(f, ["a.test.mjs"]);
  assert.equal(exitCode, 1);
  assert.match(
    output.trimEnd().split("\n").at(-1)!,
    /^RESULT: FAIL \(exit 1\): 5 tests missing at head, 3 added at head$/,
  );
  assert.match(output, /1× \[pass\] dropped/);
  assert.match(output, /1× \[pass\] renamed\n/);
  assert.match(output, /missing at head[^]*1× \[pass\] dup\n/);
  assert.match(output, /added at head[^]*1× \[pass\] renamed again/);
  assert.match(output, /1× \[pass\] skipped/);
  assert.match(output, /1× \[skip\] skipped/);
  assert.match(output, /1× \[todo\] todo/);
});

test("an outcome change counts as one missing and one added test", (t) => {
  const f = fixture(t, {
    "a.test.mjs": `import test from "node:test";\ntest("outcome", () => {});\n`,
  });
  f.write({
    "a.test.mjs": `import test from "node:test";\ntest("outcome", { skip: true }, () => {});\n`,
  });
  const { exitCode, output } = compare(f, ["a.test.mjs"]);
  assert.equal(exitCode, 1);
  assert.match(
    output.trimEnd().split("\n").at(-1)!,
    /^RESULT: FAIL \(exit 1\): 1 test missing at head, 1 added at head$/,
  );
});

test("pure move passes with new exports and imports, fails on one edited line", (t) => {
  const body = `test("one", () => {\n  assert.ok(1);\n});\n`;
  const f = fixture(t, {
    "a.test.mjs": `import assert from "node:assert";\nimport test from "node:test";\n\nfunction help() {}\n${body}`,
  });
  f.write({
    "a.test.mjs": `import test from "node:test";\n`,
    "helper.mjs": `export function help() {}\n`,
    "b.test.mjs": `import assert from "node:assert";\nimport test from "node:test";\nimport { help } from "./helper.mjs";\n\n${body}`,
  });
  const files = ["a.test.mjs", "b.test.mjs", "helper.mjs"];
  const pass = compare(f, files, true);
  assert.equal(pass.exitCode, 0, pass.output);
  assert.equal(pass.output.trimEnd().split("\n").at(-1), "RESULT: PASS");
  f.write({
    "b.test.mjs": readFileSync(join(f.root, "b.test.mjs"), "utf8").replace(
      "ok(1)",
      "ok(2)",
    ),
  });
  const fail = compare(f, files, true);
  assert.equal(fail.exitCode, 1);
  assert.match(
    fail.output.trimEnd().split("\n").at(-1)!,
    /^RESULT: FAIL \(exit 1\): move proof: 1 difference$/,
  );
  assert.match(fail.output, / {4}- a\.test\.mjs:\d+: {3}assert\.ok\(1\);/);
  assert.match(fail.output, / {4}\+ b\.test\.mjs:\d+: {3}assert\.ok\(2\);/);
});

test("a changed lockfile gets its own install at base; an unchanged one is shared", (t) => {
  const dep = (version: string, value: string) => ({
    [`vendor/dep-${version}/package.json`]: JSON.stringify({
      name: "dep",
      version: "1.0.0",
      main: "index.js",
    }),
    [`vendor/dep-${version}/index.js`]: `module.exports = ${JSON.stringify(value)};\n`,
  });
  const app = (version: string) => ({
    "package.json": JSON.stringify({
      type: "module",
      dependencies: { dep: `file:vendor/dep-${version}` },
    }),
    "dep.test.mjs": `import test from "node:test";\nimport dep from "dep";\ntest(\`dep \${dep}\`, () => {});\n`,
  });
  const f = fixture(t, {
    ...dep("one", "one"),
    ...dep("two", "two"),
    ...app("one"),
  });
  // CI=true makes pnpm default to a frozen lockfile; this fixture regenerates one.
  const install = ["install", "--ignore-scripts", "--no-frozen-lockfile"];
  f.run("pnpm", install);
  f.run("git", ["add", "-f", "pnpm-lock.yaml"]);
  f.run("git", ["commit", "-m", "lock"]);
  const same = compare(f, ["dep.test.mjs"]);
  assert.equal(same.exitCode, 0, same.output);
  f.write(app("two"));
  f.run("pnpm", install);
  const changed = compare(f, ["dep.test.mjs"]);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /missing at head[^]*\[pass\] dep one/);
  assert.match(changed.output, /added at head[^]*\[pass\] dep two/);
});

test("leaves the caller's checkout, the worktree list and the temp directory as found", (t) => {
  const f = fixture(t, { "a.test.mjs": testFile("one") });
  f.write({ "a.test.mjs": testFile("one", "two") });
  assertLeavesNothingBehind(t, f, () => {
    compare(f, ["a.test.mjs"]);
    assert.throws(() =>
      withBaseWorktree(f.root, "HEAD", () => {
        throw new Error("boom");
      }),
    );
  });
  assert.equal(git(f.root, ["config", "core.bare"]).trim(), "false");
});

test("the leak check fails when the tool leaves its own scratch directory behind", (t) => {
  const f = fixture(t, { "a.test.mjs": testFile("one") });
  assert.throws(
    () =>
      assertLeavesNothingBehind(t, f, () =>
        withBaseWorktree(f.root, "HEAD", () => {
          // The same name and parent withBaseWorktree gives its scratch directory.
          mkdtempSync(join(tmpdir(), "test-inventory-"));
        }),
      ),
    (error: Error) =>
      error.name === "AssertionError" && /test-inventory-/.test(error.message),
  );
});

// Points the tool's TMPDIR at a directory only this call uses, so a process
// elsewhere in the shared temp directory cannot change what is listed.
function assertLeavesNothingBehind(
  t: TestContext,
  f: Fixture,
  action: () => void,
): void {
  const privateTmp = mkdtempSync(join(tmpdir(), "test-inventory-test-"));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    rmSync(privateTmp, { recursive: true, force: true });
  });
  const snapshot = () => ({
    status: f.status(),
    worktrees: git(f.root, ["worktree", "list"]),
    temp: scratchDirs(privateTmp),
  });
  const before = snapshot();
  action();
  assert.deepEqual(snapshot(), before);
}

function scratchDirs(directory: string): string[] {
  return readdirSync(directory).filter(
    (name) => name.startsWith("test-inventory-") && !name.includes("fixture"),
  );
}

test("SUITE_GLOBS match the globs of npm run test:unit", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const globs = scripts["test:unit:inner"]!.split(" ").filter((word) =>
    /\.test\./.test(word),
  );
  assert.deepEqual(SUITE_GLOBS, globs);
});

test("the command line reports usage and run errors, and help has no result", (t) => {
  const cli = join(import.meta.dirname, "test-inventory.ts");
  const f = fixture(t, { "a.test.mjs": testFile("one") });
  const bad = spawnSync(process.execPath, [cli, "--nope"], {
    cwd: f.root,
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: node scripts\/test-inventory\.ts/);
  assert.match(
    bad.stderr.trimEnd().split("\n").at(-1)!,
    /^RESULT: ERROR \(exit 2\):/,
  );
  const runError = spawnSync(
    process.execPath,
    [cli, "--base", "HEAD", "typo.test.mjs"],
    {
      cwd: f.root,
      encoding: "utf8",
    },
  );
  assert.equal(runError.status, 2);
  assert.match(
    runError.stderr.trimEnd().split("\n").at(-1)!,
    /^RESULT: ERROR \(exit 2\): .*matches no file/,
  );
  const invalidBase = spawnSync(
    process.execPath,
    [cli, "--base", "no-such-ref", "a.test.mjs"],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(invalidBase.status, 2);
  const lastErrorLine = invalidBase.stderr.trimEnd().split("\n").at(-1)!;
  assert.match(lastErrorLine, /^RESULT: ERROR \(exit 2\): /);
  assert.doesNotMatch(lastErrorLine, /\r?\n/);
  const help = spawnSync(process.execPath, [cli, "--help"], {
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.doesNotMatch(help.stdout, /^RESULT:/m);
  assert.match(help.stdout, /whitespace outside literals/);
});
