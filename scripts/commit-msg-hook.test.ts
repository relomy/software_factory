import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function commitMessageHook(t: TestContext, message: string) {
  const directory = mkdtempSync(join(tmpdir(), "commit-msg-"));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const file = join(directory, "COMMIT_EDITMSG");
  writeFileSync(file, message);
  return spawnSync("sh", [".husky/commit-msg", file], {
    cwd: root,
    encoding: "utf8",
  });
}

// The rule itself is tested in ts-standard; this covers the wiring.
test("the commit-msg hook runs the shared subject check on the first line", (t) => {
  assert.equal(
    commitMessageHook(
      t,
      "build(deps): bump thing\n\nAny body. Without a rule.\n",
    ).status,
    0,
  );
  const result = commitMessageHook(t, "Bad subject\n\nfix: repair thing\n");
  assert.equal(result.status, 1);
  assert.notEqual(result.stderr, "");
});
