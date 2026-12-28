import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { childEnv } from "./test-support/child-env.ts";

const runner = fileURLToPath(new URL("./run-unit-tests.mjs", import.meta.url));

test("tests see CI=true whatever the caller's CI is", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "ci-env.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { test } from "node:test";

test("CI is true", () => {
  assert.equal(process.env.CI, "true");
});
`,
  );
  const unset = { ...process.env };
  delete unset["CI"];
  for (const env of [unset, { ...process.env, CI: "false" }]) {
    const result = spawnSync(process.execPath, [runner, probe], {
      env: childEnv(env),
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
});
