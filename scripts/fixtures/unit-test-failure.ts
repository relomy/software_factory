import assert from "node:assert/strict";
import { test } from "node:test";

test("fixture fails immediately", () => {
  assert.fail("fixture assertion");
});
