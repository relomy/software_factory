// The name and message the task acceptance records in `validation-error.json` for whatever a failed run throws.
import assert from "node:assert/strict";
import test from "node:test";
import { errorFields } from "./claude-task-acceptance.ts";

test("an Error records its name and message", () => {
  assert.deepEqual(errorFields(new TypeError("bad head")), {
    name: "TypeError",
    message: "bad head",
  });
});

test("a thrown object that is not an Error still records its name and message", () => {
  assert.deepEqual(errorFields({ name: "ShapeError", message: "no head" }), {
    name: "ShapeError",
    message: "no head",
  });
  assert.deepEqual(errorFields({ code: 1 }), {
    name: undefined,
    message: undefined,
  });
});

test("a thrown value that is not an object records neither", () => {
  for (const value of ["failed", 7, null, undefined])
    assert.deepEqual(errorFields(value), {});
});
