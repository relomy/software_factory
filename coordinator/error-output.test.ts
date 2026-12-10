import assert from "node:assert/strict";
import test from "node:test";
import { errorMessageText } from "./error-output.ts";

test("errorMessageText returns the message of an Error", () => {
  assert.equal(errorMessageText(new Error("disk full")), "disk full");
});

test("errorMessageText stringifies non-Error values", () => {
  assert.equal(errorMessageText("plain string"), "plain string");
  assert.equal(errorMessageText(42), "42");
  assert.equal(errorMessageText({ code: 7 }), "[object Object]");
});
