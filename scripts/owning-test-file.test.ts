import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { owningTestFileName } from "./run-unit-tests/owning-test-file.ts";

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "owning-test-file-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("names a test file relative to the resolved working directory", (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "real", "sub"), { recursive: true });
  writeFileSync(join(root, "real", "sub", "a.test.ts"), "");
  symlinkSync(join(root, "real"), join(root, "link"));
  // The same file reached through a symlinked directory gets the same name.
  assert.equal(
    owningTestFileName(
      join(root, "link", "sub", "a.test.ts"),
      join(root, "link"),
    ),
    "sub/a.test.ts",
  );
  assert.equal(
    owningTestFileName(
      join(root, "real", "sub", "a.test.ts"),
      realpathSync(root) + "/real",
    ),
    "sub/a.test.ts",
  );
});

test("a file that does not exist has no name", (t) => {
  assert.throws(
    () => owningTestFileName(join(scratch(t), "none.test.ts"), "."),
    {
      code: "ENOENT",
    },
  );
});
