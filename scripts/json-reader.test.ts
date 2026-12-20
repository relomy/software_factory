import assert from "node:assert/strict";
import { test } from "node:test";
import { isRecord, readJsonLines } from "./test-support/json-reader.ts";

test("readJsonLines returns one parsed value per non-empty line", () => {
  const values = readJsonLines('{"a":1}\n\n  \n[2]\n"three"\n');
  assert.deepEqual(values, [{ a: 1 }, [2], "three"]);
});

test("readJsonLines returns an empty list for empty text", () => {
  assert.deepEqual(readJsonLines(""), []);
});

test("readJsonLines throws on a malformed line", () => {
  assert.throws(() => readJsonLines('{"a":1}\nnot json'), SyntaxError);
});

test("isRecord accepts plain objects and rejects null, arrays and primitives", () => {
  assert.equal(isRecord({ a: 1 }), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord("x"), false);
  assert.equal(isRecord(3), false);
});

test("isRecord narrows so a caller reads a field without a cast", () => {
  const [value] = readJsonLines('{"signal":"SIGTERM"}');
  assert.ok(isRecord(value));
  assert.equal(value.signal, "SIGTERM");
});
