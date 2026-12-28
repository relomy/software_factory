import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { childEnv } from "./test-support/child-env.ts";

const runner = new URL("./run-unit-tests.mjs", import.meta.url);

// A passing run whose sweep listing throws `message`, with `code` when given.
// Its TMPDIR is empty, so the startup cleanup never lists.
function runWithFailingListing(t: TestContext, message: string, code?: string) {
  const base = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parent = join(base, "parent");
  mkdirSync(parent);
  const file = join(base, "ok.test.mjs");
  writeFileSync(
    file,
    'import { test } from "node:test"; test("ok", () => {});\n',
  );
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests([${JSON.stringify(file)}], {
         countSpawns: false,
         listEnvironmentTable: () => {
           throw Object.assign(new Error(${JSON.stringify(message)}), ${JSON.stringify({ code })});
         },
       });`,
    ],
    {
      env: childEnv({ ...process.env, TMPDIR: parent }),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
}

test("a sweep listing refused with EPERM prints one informational line", (t) => {
  const result = runWithFailingListing(t, "spawnSync /bin/ps EPERM", "EPERM");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stderr,
    "Leftover-process sweep unavailable in this sandbox; test results are unaffected.\n",
  );
});

for (const [name, message, code] of [
  ["another code", "spawnSync /bin/ps ETIMEDOUT", "ETIMEDOUT"],
  ["EPERM only in its message", "spawnSync /bin/ps EPERM", undefined],
] as const) {
  test(`a sweep listing that fails with ${name} is reported with its message`, (t) => {
    const result = runWithFailingListing(t, message, code);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stderr,
      `Unit suite leftover sweep skipped: ${message}\n`,
    );
  });
}
