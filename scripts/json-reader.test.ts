import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isRecord,
  readJson,
  readJsonLines,
  readRecord,
} from "./test-support/json-reader.ts";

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

test("readJsonLines throws on a line of only characters JSON does not treat as whitespace", () => {
  assert.throws(() => readJsonLines('{"a":1}\n\u00a0\n'), SyntaxError);
  assert.throws(() => readJsonLines('\ufeff\n{"a":1}'), SyntaxError);
});

test("readJsonLines skips lines of JSON whitespace, including a CRLF ending", () => {
  assert.deepEqual(readJsonLines('{"a":1}\r\n \t\r\n[2]\r\n'), [{ a: 1 }, [2]]);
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

test("readJson parses one whole document, multi-line, as unknown", () => {
  const value = readJson('{\n  "name": "x",\n  "list": [1, 2]\n}\n');
  assert.ok(isRecord(value));
  assert.equal(value.name, "x");
  assert.deepEqual(value.list, [1, 2]);
});

test("readJson throws on malformed text", () => {
  assert.throws(() => readJson("{"), SyntaxError);
});

test("readRecord returns a parsed object and throws on a non-object or malformed text", () => {
  assert.deepEqual(readRecord('{"a":1}'), { a: 1 });
  assert.throws(() => readRecord("[1]"), assert.AssertionError);
  assert.throws(() => readRecord("null"), assert.AssertionError);
  assert.throws(() => readRecord("{"), SyntaxError);
});
