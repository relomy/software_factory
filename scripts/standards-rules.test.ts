// The `standards` oxlint plugin: each rule has a passing and a failing case.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  allowedInTests,
  forbiddenInTests,
  forbiddenOutsideTests,
} from "./test-support/standards-fixtures.ts";

const root = join(import.meta.dirname, "..");
const config = {
  jsPlugins: [
    { name: "standards", specifier: join(root, "scripts/standards-rules.ts") },
  ],
  rules: {
    "standards/no-grab-bag-filename": "error",
    "standards/no-untracked-test-input": "error",
    "standards/no-file-url-pathname": "error",
  },
};

function lint(t: TestContext, files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "standards-rules-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, ".oxlintrc.json"), JSON.stringify(config));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  }
  const result = spawnSync(
    join(root, "node_modules/.bin/oxlint"),
    ["-c", ".oxlintrc.json", ...Object.keys(files)],
    { cwd, encoding: "utf8" },
  );
  return { status: result.status, output: result.stdout + result.stderr };
}

test("a file named utils or helpers fails, with any extension or directory", (t) => {
  for (const path of [
    "utils.ts",
    "helpers.mjs",
    "src/utils.test.ts",
    "src/helpers.js",
  ]) {
    const result = lint(t, { [path]: "export const a = 1;\n" });
    assert.equal(result.status, 1, `${path}: ${result.output}`);
    assert.match(result.output, /grab-bag name/, path);
  }
});

test("files named for a responsibility pass, including ones that contain utils or helpers", (t) => {
  const result = lint(t, {
    "scratch-repo.ts": "export const a = 1;\n",
    "string-utils-lookup.ts": "export const b = 1;\n",
    "helpers-notes/readme.ts": "export const c = 1;\n",
  });
  assert.equal(result.status, 0, result.output);
});

for (const [title, source] of Object.entries(forbiddenInTests)) {
  test(`a test file with ${title} fails`, (t) => {
    const result = lint(t, { "case.test.ts": source });
    assert.equal(result.status, 1, result.output);
    assert.match(
      result.output,
      /clean `pnpm install --frozen-lockfile --ignore-scripts` checkout/,
    );
  });
}

test("the same text passes in a file that is not a test", (t) => {
  const result = lint(t, {
    "production.ts": forbiddenOutsideTests,
  });
  assert.equal(result.status, 0, result.output);
});

test("a path that is only named or written, and tracked paths, pass in a test file", (t) => {
  const result = lint(t, {
    "case.test.ts": allowedInTests,
  });
  assert.equal(result.status, 0, result.output);
});

test("the pathname of a URL built from import.meta.url fails, however it is wrapped", (t) => {
  for (const source of [
    'export const a = new URL("./x.ts", import.meta.url).pathname;\n',
    'export const a = new URL("./x.ts", import.meta.url)\n  .pathname;\n',
    'export const a = new URL(import.meta.url)["pathname"];\n',
  ]) {
    const result = lint(t, { "case.ts": source });
    assert.equal(result.status, 1, `${source}: ${result.output}`);
    assert.match(result.output, /fileURLToPath/);
  }
});

test("fileURLToPath and the pathname of an HTTP URL pass", (t) => {
  const result = lint(t, {
    "case.ts": [
      'import { fileURLToPath } from "node:url";',
      'export const a = fileURLToPath(new URL("./x.ts", import.meta.url));',
      "export const b = new URL(request.url).pathname;",
      'export const c = new URL("./x", base).pathname;',
      "",
    ].join("\n"),
  });
  assert.equal(result.status, 0, result.output);
});

test("the repository configuration enables each rule", () => {
  const source = readFileSync(join(root, ".oxlintrc.json"), "utf8");
  assert.match(source, /"standards\/no-grab-bag-filename": "error"/);
  assert.match(source, /"standards\/no-untracked-test-input": "error"/);
  assert.match(source, /"standards\/no-file-url-pathname": "error"/);
});
