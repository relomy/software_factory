// The checks every reader of a parsed JSON record shares: an object, and a field an older record may lack.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isOptional,
  isOptionalArray,
  isOptionalObject,
  isOptionalString,
  isRecord,
} from "./json-record.ts";

test("a record is an object that is neither null nor a list", () => {
  assert.equal(isRecord({}), true);
  for (const value of [null, [], "text", 3, undefined])
    assert.equal(isRecord(value), false, String(value));
});

test("an optional field may be absent but must have the type when present", () => {
  assert.equal(isOptional(undefined, "number"), true);
  assert.equal(isOptional(3, "number"), true);
  assert.equal(isOptional("3", "number"), false);
  assert.equal(isOptionalString(undefined), true);
  assert.equal(isOptionalString("text"), true);
  for (const value of [3, null, {}, []])
    assert.equal(isOptionalString(value), false, String(value));
  assert.equal(isOptionalObject(undefined), true);
  assert.equal(isOptionalObject({}), true);
  for (const value of [null, [], "text"])
    assert.equal(isOptionalObject(value), false, String(value));
  assert.equal(isOptionalArray(undefined), true);
  assert.equal(isOptionalArray([]), true);
  for (const value of [null, {}, "text"])
    assert.equal(isOptionalArray(value), false, String(value));
});
