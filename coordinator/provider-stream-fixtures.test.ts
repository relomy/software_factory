// The stream-line builders keep the members of the lines their writers print.
import assert from "node:assert/strict";
import test from "node:test";
import { claudeSystemInit } from "./provider-stream-fixtures.ts";

test("Claude's init line names the session a later resume takes", () => {
  assert.deepEqual(JSON.parse(claudeSystemInit("S1")), {
    type: "system",
    subtype: "init",
    session_id: "S1",
  });
});
