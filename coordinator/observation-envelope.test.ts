// The observer's envelopes: roots and children correlate across invocations, only the closed allowlist is sent,
// delivery is bounded by queue, failure and deadline, and invalid identities and timings are omitted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createObserver } from "./observation.ts";
import { facts, metadata, spansIn } from "./observation-fixture.ts";
import type { Envelope } from "./observation-fixture.ts";
import { SAVED_AND_UNRECOGNIZED_STATUSES } from "./saved-status-fixture.ts";

test("a later invocation supplies the missing root without replaying children", async () => {
  const bodies: Envelope[] = [];
  const first = createObserver({
    send: async (body: Envelope) => bodies.push(body),
  });
  first.attempt(facts);
  await first.flush();
  assert.deepEqual(
    spansIn(bodies).map((span) => span.name),
    ["factory.attempt"],
  );
  const later = createObserver({
    send: async (body: Envelope) => bodies.push(body),
  });
  later.run({
    ...facts,
    invocationId: "33333333-3333-4333-8333-333333333333",
    invocationKind: "recovery",
    outcome: "human-review",
  });
  await later.flush();
  const [child, root] = spansIn(bodies);
  assert.ok(child && root);
  assert.equal(root.traceId, child.traceId);
  assert.equal(root.spanId, child.parentSpanId);
  assert.notEqual(metadata(root).invocation_id, metadata(child).invocation_id);
  assert.equal(metadata(root).invocation_kind, "recovery");
  assert.equal(root.status, undefined);
});

test("complete envelopes contain only the closed structural and metadata allowlist", async () => {
  const bodies: Envelope[] = [];
  const observer = createObserver({
    send: async (body: Envelope) => bodies.push(body),
  });
  observer.attempt({
    ...facts,
    phase: "PRIVATE",
    outcome: "PRIVATE",
    repair: "PRIVATE",
    // @ts-expect-error -- the fixture carries a field the observer must drop
    input: "PRIVATE",
    output: "PRIVATE",
    error: "PRIVATE",
  });
  await observer.flush();
  const body = bodies[0];
  assert.ok(body);
  assert.deepEqual(Object.keys(body), ["resourceSpans"]);
  assert.deepEqual(Object.keys(body.resourceSpans[0]), [
    "resource",
    "scopeSpans",
  ]);
  assert.deepEqual(body.resourceSpans[0].resource, {
    attributes: [
      { key: "service.name", value: { stringValue: "software-factory" } },
    ],
  });
  assert.deepEqual(Object.keys(body.resourceSpans[0].scopeSpans[0]), ["spans"]);
  const span = spansIn(bodies)[0];
  assert.ok(span);
  assert.deepEqual(
    Object.keys(span).sort(),
    [
      "traceId",
      "spanId",
      "parentSpanId",
      "name",
      "kind",
      "startTimeUnixNano",
      "endTimeUnixNano",
      "attributes",
    ].sort(),
  );
  assert.deepEqual(
    Object.keys(metadata(span)).sort(),
    [
      "schema_version",
      "observation_kind",
      "run_id",
      "invocation_id",
      "attempt_id",
      "correlation_status",
      "invocation_kind",
      "outcome",
      "phase",
      "attempt_number",
      "result_repair",
      "correction",
      "langfuse.observation.type",
      "langfuse.trace.name",
    ].sort(),
  );
  assert.match(span.traceId, /^[a-f0-9]{32}$/);
  assert.match(span.spanId, /^[a-f0-9]{16}$/);
  assert.ok(!JSON.stringify(bodies).includes("PRIVATE"));
});

test("queue overflow, transport throw and rejection are bounded", async () => {
  for (const send of [
    () => {
      throw new Error("PRIVATE");
    },
    async () => {
      throw new Error("PRIVATE");
    },
  ]) {
    const diagnostics: string[] = [];
    const observer = createObserver({
      send,
      diagnostic: () => diagnostics.push("delivery"),
    });
    observer.run(facts);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    assert.deepEqual(diagnostics, ["delivery"]);
  }
  const bodies: Envelope[] = [];
  const observer = createObserver({
    limit: 2,
    send: async (body: Envelope) => bodies.push(body),
  });
  for (let attempt = 1; attempt < 1000; attempt++)
    observer.attempt({ ...facts, attempt });
  observer.run(facts);
  await Promise.all([observer.flush(), observer.flush()]);
  assert.equal(bodies.length, 1);
  // One slot stays reserved for the root, which is emitted after the attempts.
  assert.deepEqual(
    spansIn(bodies).map((span) => span.name),
    ["factory.attempt", "factory.run"],
  );
});

test("stalled delivery aborts within the overall deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  const observer = createObserver({
    send: (_: unknown, value: AbortSignal) => {
      signal = value;
      return new Promise(() => {});
    },
  });
  observer.run(facts);
  const flushing: unknown = observer.flush();
  await Promise.resolve();
  t.mock.timers.tick(1800);
  await flushing;
  assert.ok(signal);
  assert.equal(signal.aborted, true);
});

test("child-first observations use the same root identifiers and omit private content", async () => {
  const sent: Envelope[] = [];
  const observer = createObserver({
    send: async (body: Envelope) => sent.push(body),
  });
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
    // @ts-expect-error -- the fixture carries a field the observer must drop
    secret: "SENTINEL",
  });
  observer.run({ ...common, outcome: "human-review" });
  await observer.flush();
  const spans = sent.flatMap(
    (body) => body.resourceSpans[0].scopeSpans[0].spans,
  );
  assert.equal(spans.length, 2);
  assert.ok(spans[0]?.status && spans[1]);
  assert.equal(spans[0].traceId, spans[1].traceId);
  assert.equal(spans[0].parentSpanId, spans[1].spanId);
  assert.ok(!JSON.stringify(sent).includes("SENTINEL"));
  assert.equal(spans[0].status.code, 2);
});

test("a span carries error status for exactly the unsuccessful ends", async () => {
  // The phase outcomes a span reports, every status a saved record can hold, and one this code does not know.
  const outcomes = [
    "started",
    "completed",
    "unknown",
    ...SAVED_AND_UNRECOGNIZED_STATUSES,
  ];
  const errored: string[] = [];
  for (const outcome of outcomes) {
    const bodies: Envelope[] = [];
    const observer = createObserver({
      send: async (body: Envelope) => bodies.push(body),
    });
    observer.run({ ...facts, outcome });
    observer.attempt({ ...facts, outcome });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each outcome gets its own observer, flushed before the next.
    await observer.flush();
    const codes = spansIn(bodies).map((span) => span.status?.code);
    assert.equal(codes.length, 2);
    assert.equal(codes[0], codes[1], outcome);
    if (codes[0] !== undefined) {
      assert.equal(codes[0], 2);
      errored.push(outcome);
    }
  }
  assert.deepEqual(errored, ["checks-failed", "failed"]);
});

test("invalid identities and timings are omitted", async () => {
  const sent: Envelope[] = [];
  const observer = createObserver({
    send: async (body: Envelope) => sent.push(body),
  });
  observer.run({ runId: "bad", invocationId: "bad", start: "bad", end: "bad" });
  await observer.flush();
  assert.deepEqual(sent, []);
});
