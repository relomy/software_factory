import { test } from "node:test";
import assert from "node:assert/strict";
import { createObserver } from "./observation.mjs";

test("child-first observations use the same root identifiers and omit private content", async () => {
  const sent = [];
  const observer = createObserver({ send: async (body) => sent.push(body) });
  const common = {
    runId: "11111111-1111-4111-8111-111111111111",
    invocationId: "22222222-2222-4222-8222-222222222222",
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-01T00:00:01.000Z",
  };
  observer.attempt({
    ...common,
    phase: "checks",
    attempt: 1,
    outcome: "failed",
    secret: "SENTINEL",
  });
  observer.run({ ...common, outcome: "human-review" });
  await observer.flush();
  const spans = sent.flatMap(
    (body) => body.resourceSpans[0].scopeSpans[0].spans
  );
  assert.equal(spans.length, 2);
  assert.equal(spans[0].traceId, spans[1].traceId);
  assert.equal(spans[0].parentSpanId, spans[1].spanId);
  assert.ok(!JSON.stringify(sent).includes("SENTINEL"));
  assert.equal(spans[0].status.code, 2);
});

test("invalid identities and timings are omitted", async () => {
  const sent = [];
  const observer = createObserver({ send: async (body) => sent.push(body) });
  observer.run({ runId: "bad", invocationId: "bad", start: "bad", end: "bad" });
  await observer.flush();
  assert.deepEqual(sent, []);
});
