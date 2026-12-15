import assert from "node:assert/strict";
import test from "node:test";
import { createOutputTail } from "./push-output.ts";

function redact(text: string) {
  const tail = createOutputTail();
  tail.retain(Buffer.from(text));
  return tail.redacted([]);
}

test("the retained UTF-8 tail stays within the byte limit", () => {
  const output = redact(`é${"x".repeat(8191)}`);
  assert.ok(Buffer.byteLength(output) <= 8192);
});
