// The engine's observations: unfinished attempts stay invisible, recovery emits only new attempts, observer failures
// leave persisted execution unchanged, and spans follow the persisted attempts after cleanup and lease release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createObserver } from "./observation.mjs";
import { runTask } from "./engine.ts";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { facts, isSavedRun, metadata, spansIn } from "./observation-fixture.ts";
import type { Envelope } from "./observation-fixture.ts";

/** The context fields the recovery test's runners read. */
interface RecoveryContext {
  head: string;
  recordContinuation: (record: unknown) => Promise<void>;
}

test("unfinished engine attempts stay invisible and shutdown flush cannot delay the settled result past two seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-deadline-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let enterPhase: (value?: unknown) => void,
    finishPhase: ((value: unknown) => void) | undefined,
    enterFlush: (value?: unknown) => void;
  const phaseEntered = new Promise((resolve) => {
    enterPhase = resolve;
  });
  const flushEntered = new Promise((resolve) => {
    enterFlush = resolve;
  });
  const observations: unknown[] = [];
  let closed = false;
  const running = runTask(
    { id: "deadline", input: { head: "1".repeat(40) } },
    {
      run() {
        enterPhase();
        return new Promise((resolve) => {
          finishPhase = resolve;
        });
      },
      async close() {
        closed = true;
      },
    },
    directory,
    {
      diagnosticsRunId: facts.runId,
      coordinatorIdentity: { commit: "a".repeat(40), dirty: false },
      observer: {
        attempt: (value) => observations.push(value),
        run: (value) => observations.push(value),
        flush() {
          enterFlush();
          return new Promise(() => {});
        },
      },
    },
  );
  await phaseEntered;
  assert.deepEqual(observations, []);
  const unfinished: unknown = JSON.parse(
    await readFile(join(directory, "deadline.json"), "utf8"),
  );
  assert.ok(isSavedRun(unfinished));
  assert.equal(unfinished.history[0].status, "started");
  assert.equal(unfinished.history[0].completedAt, undefined);
  assert.ok(finishPhase);
  finishPhase({ result: "question", questions: ["synthetic question"] });
  await flushEntered;
  assert.equal(closed, true);
  await assert.rejects(access(join(directory, "active-task.lock")));
  t.mock.timers.tick(1950);
  const state = await running;
  assert.equal(state.status, "needs-human");
  assert.equal(observations.length, 2);
});

test("engine recovery emits only new attempts and distinguishes repair and correction", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = {
    id: "recovery",
    request: "PRIVATE",
    input: { head: "1".repeat(40) },
  };
  const identity = { commit: "a".repeat(40), dirty: false };
  const bodies: Envelope[] = [];
  const observer = () =>
    createObserver({ send: async (body: Envelope) => bodies.push(body) });
  const first = await runTask(
    task,
    {
      async run(phase: string, context: RecoveryContext) {
        if (phase === "implementation") {
          await context.recordContinuation({ resumed: true });
          return { result: "implemented", head: "2".repeat(40) };
        }
        return { result: "failed", findings: ["PRIVATE"] };
      },
    },
    directory,
    {
      observer: observer(),
      diagnosticsRunId: facts.runId,
      coordinatorIdentity: identity,
    },
  );
  assert.equal(first.status, "checks-failed");
  const oldCount = first.history.length;
  const firstSpans = spansIn(bodies);
  const [firstSpan] = firstSpans;
  assert.ok(firstSpan);
  assert.equal(metadata(firstSpan).result_repair, "observed");
  bodies.length = 0;
  let checkCount = 0;
  const recovered = await runTask(
    task,
    {
      async run(phase: string, context: RecoveryContext) {
        if (phase === "checks")
          return ++checkCount === 1
            ? { result: "failed", findings: ["PRIVATE"] }
            : { result: "passed" };
        if (phase === "correction")
          return { result: "implemented", head: "3".repeat(40) };
        return { result: "reviewed", reviewedHead: context.head };
      },
    },
    directory,
    {
      observer: observer(),
      diagnosticsRunId: facts.invocationId,
      coordinatorIdentity: identity,
      resumeChecks: true,
    },
  );
  assert.equal(recovered.status, "human-review");
  const newSpans = spansIn(bodies);
  assert.equal(newSpans.length, recovered.history.length - oldCount + 1);
  assert.ok(newSpans.every((span) => span.traceId === firstSpan.traceId));
  assert.ok(
    newSpans.every((span) => metadata(span).invocation_kind === "recovery"),
  );
  const correction = newSpans.find(
    (span) => metadata(span).phase === "correction",
  );
  assert.ok(correction);
  assert.equal(metadata(correction).correction, "yes");
  assert.ok(!JSON.stringify(bodies).includes("PRIVATE"));
});

test("observer failures leave persisted execution and cleanup unchanged", async (t) => {
  for (const observer of [
    undefined,
    {
      attempt() {
        throw Error("PRIVATE");
      },
      run: async () => {
        throw Error("PRIVATE");
      },
      flush: async () => {
        throw Error("PRIVATE");
      },
    },
    createObserver({
      send: async () => {
        throw Error("PRIVATE");
      },
    }),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const directory = await mkdtemp(
      join(tmpdir(), "factory-observer-failure-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    let closed = false;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(
      runTask(
        { id: "failure", input: { head: "1".repeat(40) } },
        {
          async run() {
            throw Error("runner failure");
          },
          async close() {
            closed = true;
          },
        },
        directory,
        {
          observer,
          diagnosticsRunId: facts.runId,
          coordinatorIdentity: { commit: "a".repeat(40), dirty: false },
        },
      ),
      /runner failure/,
    );
    const saved: unknown = JSON.parse(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await readFile(join(directory, "failure.json"), "utf8"),
    );
    assert.ok(isSavedRun(saved));
    assert.equal(saved.status, "failed");
    assert.equal(saved.error, "runner failure");
    assert.equal(saved.history[0].status, "failed");
    assert.equal(closed, true);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(access(join(directory, "active-task.lock")));
    assert.ok(!JSON.stringify(saved).includes("PRIVATE"));
  }
});

test("engine observes persisted attempts and flushes after cleanup and lease release", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let closed = false;
  const sent: Envelope[] = [];
  const observer = createObserver({
    send: async (body: Envelope) => {
      assert.equal(closed, true);
      await assert.rejects(access(join(directory, "active-task.lock")));
      sent.push(body);
    },
  });
  const state = await runTask(
    { id: "private-task", request: "PRIVATE", input: { head: "1".repeat(40) } },
    {
      async run() {
        return { result: "question", questions: ["PRIVATE"] };
      },
      async close() {
        closed = true;
      },
    },
    directory,
    {
      observer,
      diagnosticsRunId: "11111111-1111-4111-8111-111111111111",
      coordinatorIdentity: { commit: "a".repeat(40), dirty: false },
    },
  );
  const saved: unknown = JSON.parse(
    await readFile(join(directory, "private-task.json"), "utf8"),
  );
  assert.ok(isSavedRun(saved));
  const spans = sent.flatMap(
    (body) => body.resourceSpans[0].scopeSpans[0].spans,
  );
  assert.equal(spans.length, 2);
  assert.ok(spans[0] && spans[1]);
  assert.ok(saved.history[0].completedAt !== undefined);
  assert.ok(typeof state.finishedAt === "string");
  assert.equal(
    spans[0].startTimeUnixNano,
    String(BigInt(Date.parse(saved.history[0].at)) * 1000000n),
  );
  assert.equal(
    spans[0].endTimeUnixNano,
    String(BigInt(Date.parse(saved.history[0].completedAt)) * 1000000n),
  );
  assert.equal(
    spans[1].endTimeUnixNano,
    String(BigInt(Date.parse(state.finishedAt)) * 1000000n),
  );
  assert.ok(!JSON.stringify(sent).includes("PRIVATE"));
});
