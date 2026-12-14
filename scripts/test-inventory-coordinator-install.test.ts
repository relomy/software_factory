import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixtureRepo, type Fixture } from "./test-inventory-fixture.ts";
import { runTestInventory } from "./test-inventory-run.ts";

function compare(f: Fixture, patterns: string[]) {
  return runTestInventory({
    cwd: f.root,
    baseRef: "HEAD",
    patterns,
    pureMove: false,
  });
}

function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo(base);
  t.after(() => f.dispose());
  return f;
}

test("a changed coordinator pnpm lockfile gets its own pnpm install at base", (t) => {
  const dep = (version: string, value: string) => ({
    [`coordinator/vendor/dep-${version}/package.json`]: JSON.stringify({
      name: "dep",
      version: "1.0.0",
      main: "index.js",
    }),
    [`coordinator/vendor/dep-${version}/index.js`]: `module.exports = ${JSON.stringify(value)};\n`,
  });
  const app = (version: string) => ({
    "coordinator/package.json": JSON.stringify({
      type: "module",
      dependencies: { dep: `file:vendor/dep-${version}` },
    }),
    "coordinator/dep.test.mjs": `import test from "node:test";\nimport dep from "dep";\ntest(\`dep \${dep}\`, () => {});\n`,
  });
  const f = fixture(t, {
    ...dep("one", "one"),
    ...dep("two", "two"),
    ...app("one"),
  });
  const install = (): void => {
    execFileSync(
      "pnpm",
      ["install", "--ignore-scripts", "--no-frozen-lockfile"],
      {
        cwd: join(f.root, "coordinator"),
        stdio: "pipe",
      },
    );
  };
  install();
  f.run("git", ["add", "-f", "coordinator/pnpm-lock.yaml"]);
  f.run("git", ["commit", "-m", "lock"]);
  const same = compare(f, ["coordinator/dep.test.mjs"]);
  assert.equal(same.exitCode, 0, same.output);
  f.write(app("two"));
  install();
  const changed = compare(f, ["coordinator/dep.test.mjs"]);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /missing at head[^]*\[pass\] dep one/);
  assert.match(changed.output, /added at head[^]*\[pass\] dep two/);
});
