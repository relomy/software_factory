import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { eligible, exportSnapshot, parseEntries } from "./mutation.ts";
import { directory, repository } from "./test-support/mutation-repository.ts";

test("eligibility accepts production modules and rejects test machinery", () => {
  for (const path of [
    "coordinator/cli.ts",
    "scripts/mutation.ts",
    "scripts/nested/deep.mjs",
    "coordinator/writer-session.ts",
  ])
    assert.equal(eligible(path), true, path);
  for (const path of [
    "coordinator/cli.test.mjs",
    "scripts/a.spec.mjs",
    "coordinator/credential.test.ts",
    "scripts/a.spec.ts",
    "scripts/a.d.ts",
    "coordinator/fixtures/x.mjs",
    "coordinator/fixture/x.mjs",
    "scripts/test-support/x.mjs",
    "scripts/tests/x.mjs",
    "scripts/__tests__/x.mjs",
    "coordinator/diagnostics/x.mjs",
    "coordinator/generated/x.mjs",
    "scripts/node_modules/x.mjs",
    "scripts/dist/x.mjs",
    "scripts/build/x.mjs",
    "scripts/coverage/x.mjs",
    "scripts/reports/x.mjs",
    "scripts/a.js",
    "scripts/a.mts",
    "docs/a.mjs",
    "other/a.mjs",
    "scripts.mjs",
    "coordinator/x.sh",
    "xcoordinator/a.mjs",
  ])
    assert.equal(eligible(path), false, path);
  // The runner plugin files are excluded by name, never by a glob.
  for (const name of ["runner", "preload", "reporter"])
    assert.equal(eligible(`scripts/mutation-node-${name}.ts`), false, name);
  assert.equal(eligible("scripts/mutation-node-other.ts"), true);
  assert.equal(eligible("coordinator/mutation-node-runner.ts"), true);
});

test("tree and index entries parse mode, blob and path, and reject conflicts", () => {
  const blob = "a".repeat(40);
  assert.deepEqual(
    parseEntries(`100644 blob ${blob}\tscripts/a b.mjs\u0000`, true),
    [{ mode: "100644", oid: blob, path: "scripts/a b.mjs" }],
  );
  assert.deepEqual(
    parseEntries(
      `100755 ${blob} 0\tscripts/x.mjs\u0000100644 ${blob} 0\ty\u0000`,
      false,
    ),
    [
      { mode: "100755", oid: blob, path: "scripts/x.mjs" },
      { mode: "100644", oid: blob, path: "y" },
    ],
  );
  assert.deepEqual(parseEntries("", false), []);
  assert.throws(
    () => parseEntries(`100644 ${blob} 2\tscripts/a.mjs\u0000`, false),
    /index conflicts/,
  );
});

test("eligibility patterns are anchored and match whole directory names", () => {
  for (const path of [
    "coordinator/a.mjs.bak",
    "coordinator/a.mjs/x.txt",
    "xscripts/a.mjs",
    "scripts/a.test.mjs.mjs",
    "scripts/a.testxmjs",
    "scripts/mytests/a.mjs",
    "scripts/fixtures-extra/a.mjs",
  ]) {
    const expected =
      path === "scripts/a.test.mjs.mjs" ||
      path.includes("mytests") ||
      path.includes("fixtures-extra");
    assert.equal(eligible(path), expected, path);
  }
  assert.equal(eligible("scripts/a.testxmjs"), false);
  assert.equal(eligible("scripts/a.testamjs"), false);
  assert.equal(eligible("scripts/a.test.mjs"), false);
  assert.equal(eligible("scripts/a.test.mjsx"), false);
  assert.equal(eligible("scripts/x.mjs/y.mjs"), true);
  assert.equal(eligible("scripts/a\nb.mjs"), true);
  assert.equal(eligible("scripts/x/tests/a.mjs"), false);
  assert.equal(eligible("scripts/testsuite/a.mjs"), true);
  assert.equal(eligible("scripts/a.spec.mjs"), false);
});

test("export keeps executable modes, nested paths and refuses unsafe entries", async (t) => {
  const { root, git } = repository(t);
  const oid = git("rev-parse", "HEAD:scripts/value.mjs").trim();
  const destination = join(directory(t), "nested/export");
  await exportSnapshot(
    root,
    {
      entries: [
        { mode: "100755", oid, path: "scripts/run.mjs" },
        { mode: "100644", oid, path: "docs/deep/file.mjs" },
      ],
    },
    destination,
  );
  const executable = (path: string) =>
    (statSync(join(destination, path)).mode & 0o100) !== 0;
  assert.equal(executable("scripts/run.mjs"), true);
  assert.equal(executable("docs/deep/file.mjs"), false);
  assert.equal(
    readFileSync(join(destination, "docs/deep/file.mjs"), "utf8"),
    "export const value = 1;\n",
  );
  const bad = join(directory(t), "bad");
  for (const entry of [
    { mode: "100644", oid, path: "../escape.mjs" },
    { mode: "100644", oid, path: "a\\b.mjs" },
    { mode: "120000", oid, path: "link.mjs" },
    { mode: "160000", oid, path: "module" },
    { mode: "", oid, path: "empty.mjs" },
  ])
    // oxlint-disable-next-line no-await-in-loop -- each unsafe entry is checked independently.
    await assert.rejects(
      exportSnapshot(root, { entries: [entry] }, bad),
      /Unsupported snapshot entry/,
      JSON.stringify(entry),
    );
});
