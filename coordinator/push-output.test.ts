import assert from "node:assert/strict";
import test from "node:test";
import { createOutputTail } from "./push-output.ts";

function redactedTail(text: string, secrets: readonly string[] = []) {
  const tail = createOutputTail();
  tail.retain(Buffer.from(text));
  return tail.redacted(secrets);
}

test("the retained UTF-8 tail stays within the byte limit", () => {
  const output = redactedTail(`é${"x".repeat(8191)}`);
  assert.ok(Buffer.byteLength(output) <= 8192);
});

test("the redacted tail drops a session secret of no recognisable shape", () => {
  const secret = "hunter2-not-a-token-shape";
  const output = redactedTail(`remote: denied for ${secret}\n`, [secret]);
  assert.ok(!output.includes(secret));
  assert.ok(output.includes("[REDACTED]"));
});
