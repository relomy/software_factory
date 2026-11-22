import assert from "node:assert/strict";
import test from "node:test";
import { countLines } from "./ratchet-count-rules.ts";

// Expected values were measured with oxlint 1.94.0 `eslint/max-lines`.
test("lines are counted as Oxlint counts them", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\nb\nc"), 3);
  assert.equal(countLines("a\nb\nc\n"), 3);
  assert.equal(countLines("a\nb\nc\n\n"), 4);
  assert.equal(countLines("\n\n\n\n"), 4);
  assert.equal(countLines("a\r\nb\r\nc\r\nd"), 4);
});

test("only a line feed ends a line", () => {
  assert.equal(countLines("a\rb\rc\rd"), 1);
  assert.equal(countLines("a b c d"), 1);
  assert.equal(countLines("a b c d"), 1);
});

test("blank lines and comment lines are counted", () => {
  assert.equal(countLines("// comment\n\n/* block\ncomment */\ncode;\n"), 5);
});
