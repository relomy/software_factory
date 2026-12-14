import assert from "node:assert/strict";
import test from "node:test";
import { encodeClaudeProjectPath } from "./test-claude-project-path.ts";

test("fake Claude session paths preserve the 200-character boundary and hash longer normalized paths", () => {
  // Expected vectors checked against the installed Sandcastle 0.14.0 encoder.
  const prefix = "-" + "a".repeat(199);
  assert.equal(encodeClaudeProjectPath("/" + "a".repeat(199)), prefix);
  assert.equal(
    encodeClaudeProjectPath("/" + "a".repeat(200)),
    prefix + "-b6ymvl",
  );
  assert.equal(
    encodeClaudeProjectPath("/" + "a".repeat(199) + "b"),
    prefix + "-b6ymvk",
  );
  assert.equal(
    encodeClaudeProjectPath("/" + "a".repeat(200) + "/\\"),
    prefix + "-b6ymvl",
  );
  assert.equal(encodeClaudeProjectPath("/"), "-");
  assert.equal(encodeClaudeProjectPath("C:\\"), "C--");
  assert.equal(encodeClaudeProjectPath("/a/😀/b/"), "-a---b");
});
