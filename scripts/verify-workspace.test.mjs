import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("independent verifier rejects missing evidence, existing workspace and live group", () => {
  const root = mkdtempSync(join(tmpdir(), "verify-test-"));
  const record = join(root, "record.json");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const run = () =>
    spawnSync(
      process.execPath,
      [resolve("scripts/verify-workspace.mjs"), record, "fixture"],
      { encoding: "utf8" },
    );
  try {
    assert.notEqual(run().status, 0);
    writeFileSync(
      record,
      JSON.stringify({ workspace: root, group: child.pid, run: "fixture" }),
    );
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /workspace.*present/i);
    assert.match(result.stderr, /group.*(live|unknown)/i);
    writeFileSync(
      record,
      JSON.stringify({
        workspace: join(root, "absent"),
        group: 99999999,
        run: "fixture",
      }),
    );
    assert.equal(run().status, 0);
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
