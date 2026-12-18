import { test } from "node:test";
import assert from "node:assert/strict";
import { createObserver, traceIdForRun } from "./observation.ts";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const facts = {
  runId: RUN_ID,
  invocationId: "22222222-2222-4222-8222-222222222222",
  start: "2026-01-01T00:00:00Z",
  end: "2026-01-01T00:00:02Z",
  phase: "implementation",
  attempt: 1,
  outcome: "completed",
};
interface TestSpan {
  name: string;
  spanId: string;
  parentSpanId?: string;
  traceId: string;
  status: { code: number };
  attributes: {
    key: string;
    value: { stringValue?: string; intValue?: string };
  }[];
}
interface TestBody {
  resourceSpans: { scopeSpans: { spans: TestSpan[] }[] }[];
}
const spansIn = (bodies: TestBody[]) =>
  bodies.flatMap((body) => body.resourceSpans[0]!.scopeSpans[0]!.spans);
const metadata = (span: TestSpan | undefined) =>
  Object.fromEntries(
    span!.attributes.map(({ key, value }) => [
      key.replace("langfuse.observation.metadata.", ""),
      value.stringValue ?? value.intValue,
    ]),
  );
const collect = () => {
  const bodies: TestBody[] = [];
  const observer = createObserver({
    send: async (body: unknown) => bodies.push(body as TestBody),
  });
  return { bodies, observer };
};

test("a Run ID maps to a stable trace ID and anything else is refused", () => {
  // Independent value: first 32 hex of sha256 over the JSON array ["trace", runId].
  assert.equal(traceIdForRun(RUN_ID), "48709fb21dbaf7a9bbc15ffeeb648372");
  for (const bad of ["", "not-a-uuid", undefined, 7, `${RUN_ID}\n`])
    assert.throws(() => traceIdForRun(bad), /Run ID UUID/);
});

test("detail spans carry schema version 2 and nest under their attempt and turn", async () => {
  const { bodies, observer } = collect();
  observer.attempt(facts);
  observer.detail({ ...facts, kind: "setup", scope: "model", sequence: 1 });
  observer.detail({
    ...facts,
    kind: "check",
    scope: "head",
    sequence: 2,
    exitCode: 1,
    outcome: "failed",
  });
  observer.detail({
    ...facts,
    kind: "turn",
    sequence: 2,
    coverage: "available",
  });
  observer.detail({
    ...facts,
    kind: "action",
    turn: 2,
    sequence: 3,
    action: "npm-test",
    timing: "call-to-result",
    exitCode: 0,
  });
  observer.run(facts);
  await observer.flush();
  const byName = new Map(spansIn(bodies).map((span) => [span.name, span]));
  const [run, attempt, setup, check, turn, action] = [
    "factory.run",
    "factory.attempt",
    "factory.setup",
    "factory.check",
    "factory.turn",
    "factory.action",
  ].map((name) => byName.get(name)!) as [
    TestSpan,
    TestSpan,
    TestSpan,
    TestSpan,
    TestSpan,
    TestSpan,
  ];
  assert.equal(run.parentSpanId, undefined);
  assert.equal(attempt.parentSpanId, run.spanId);
  assert.equal(setup.parentSpanId, attempt.spanId);
  assert.equal(check.parentSpanId, attempt.spanId);
  assert.equal(turn.parentSpanId, attempt.spanId);
  assert.equal(action.parentSpanId, turn.spanId);
  for (const span of [run, attempt, setup, check, turn, action])
    assert.equal(span.traceId, traceIdForRun(RUN_ID));
  assert.equal(new Set(spansIn(bodies).map((span) => span.spanId)).size, 6);
  assert.equal(metadata(run).schema_version, "1");
  assert.equal(metadata(attempt).schema_version, "1");
  assert.deepEqual(
    [setup, check, turn, action].map((span) => metadata(span).schema_version),
    ["2", "2", "2", "2"],
  );
  assert.equal(metadata(setup).scope, "model");
  assert.equal(metadata(check).exit_code, "1");
  assert.equal(check.status.code, 2);
  assert.equal(metadata(turn).action_coverage, "available");
  assert.equal(metadata(action).turn, "2");
  assert.equal(metadata(action).action, "npm-test");
  assert.equal(metadata(action).timing, "call-to-result");
  assert.equal(metadata(action).exit_code, "0");
});

test("detail metadata admits only closed values and drops everything else", async () => {
  const { bodies, observer } = collect();
  observer.detail({
    ...facts,
    kind: "action",
    turn: 1,
    sequence: 1,
    action: "rm -rf PRIVATE-command",
    timing: "PRIVATE",
    exitCode: 999,
    // @ts-expect-error -- the fixture carries a field the observer must drop
    command: "PRIVATE",
  });
  observer.detail({
    ...facts,
    kind: "turn",
    sequence: 1,
    coverage: "PRIVATE",
    // @ts-expect-error -- the fixture carries a field the observer must drop
    output: "PRIVATE",
  });
  await observer.flush();
  const [action, turn] = spansIn(bodies) as [TestSpan, TestSpan];
  assert.equal(metadata(action).action, "unknown");
  assert.equal(metadata(action).timing, "unknown");
  assert.equal(metadata(action).exit_code, undefined);
  assert.equal(metadata(turn).action_coverage, "unknown");
  assert.ok(!JSON.stringify(bodies).includes("PRIVATE"));
});

test("a turn exports partial action coverage and nothing outside the closed set", async () => {
  const { bodies, observer } = collect();
  observer.detail({ ...facts, kind: "turn", sequence: 1, coverage: "partial" });
  await observer.flush();
  assert.equal(metadata(spansIn(bodies)[0]).action_coverage, "partial");
});

test("a detail with an unrecognized kind, ordinal, turn or scope is rejected", async () => {
  const { bodies, observer } = collect();
  const bad: Record<string, unknown>[] = [
    { kind: "publish", sequence: 1, scope: "head" },
    { kind: "check", sequence: 0, scope: "head" },
    { kind: "check", sequence: 10001, scope: "head" },
    { kind: "check", sequence: 1.5, scope: "head" },
    { kind: "check", sequence: 1, scope: "elsewhere" },
    { kind: "check", sequence: 1 },
    { kind: "setup", sequence: 1, scope: "PRIVATE" },
    { kind: "action", sequence: 1, turn: 3, action: "npm-test" },
    { kind: "action", sequence: 1, action: "npm-test" },
    { kind: "action", sequence: 1, turn: "1", action: "npm-test" },
  ];
  for (const detail of bad) observer.detail({ ...facts, ...detail });
  observer.detail({ ...facts, kind: "check", sequence: 1, scope: "head" });
  await observer.flush();
  const spans = spansIn(bodies);
  assert.equal(spans.length, 1);
  assert.equal(metadata(spans[0]).scope, "head");
});

test("a detail without a valid attempt ordinal is dropped", async () => {
  const { bodies, observer } = collect();
  observer.detail({
    ...facts,
    attempt: undefined,
    kind: "check",
    sequence: 1,
    scope: "head",
  });
  await observer.flush();
  assert.deepEqual(bodies, []);
});

test("a busy multi-attempt run keeps its root and every attempt and marks the trace truncated", async () => {
  const { bodies, observer } = collect();
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const at = { ...facts, attempt };
    observer.attempt(at);
    for (const turn of [1, 2]) {
      observer.detail({ ...at, kind: "turn", sequence: turn });
      for (let sequence = 1; sequence <= 32; sequence++)
        observer.detail({
          ...at,
          kind: "action",
          turn,
          sequence,
          action: "npm-test",
        });
    }
  }
  observer.run(facts);
  await observer.flush();
  const spans = spansIn(bodies);
  assert.ok(spans.length <= 128);
  const roots = spans.filter((span) => span.name === "factory.run");
  const kept = spans.filter((span) => span.name === "factory.attempt");
  assert.equal(roots.length, 1);
  assert.equal(kept.length, attempts);
  assert.deepEqual(
    kept.map((span) => metadata(span).attempt_number),
    ["1", "2", "3"],
  );
  assert.ok(Number(metadata(roots[0]).spans_dropped) > 0);
  assert.ok(kept.every((span) => Number(metadata(span).spans_dropped) > 0));
});

test("a run that fits within the cap is not marked truncated", async () => {
  const { bodies, observer } = collect();
  observer.attempt(facts);
  observer.detail({ ...facts, kind: "turn", sequence: 1 });
  observer.run(facts);
  await observer.flush();
  for (const span of spansIn(bodies))
    assert.equal(metadata(span).spans_dropped, undefined);
});
