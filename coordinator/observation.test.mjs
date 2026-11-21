import { test } from "node:test";
import assert from "node:assert/strict";
import { createObserver, createLangfuseObserver } from "./observation.mjs";
import { runTask } from "./engine.mjs";
import { mkdtemp, readFile, rm, access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { spawnSync } from "node:child_process";
import { nativeSandboxOptions } from "./native-sandbox-options.mjs";

test("a failed run preserves its exit status while shutdown delivery stalls with no other live handles", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-exit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { runTask } from './coordinator/engine.mjs';
    async function main() { try {
      await runTask(
        { id: 'failed-exit', input: { head: '1'.repeat(40) } },
        { async run() { throw new Error('deadline exhausted'); }, async close() {} },
        ${JSON.stringify(directory)},
        { observer: { flush: () => new Promise(() => {}) } }
      );
    } catch {
      console.log('result-settled');
      process.exitCode = 1;
    } }
    main();
  `,
    ],
    { encoding: "utf8", timeout: 10000 }
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  assert.match(child.stdout, /result-settled/);
  const saved = JSON.parse(
    await readFile(join(directory, "failed-exit.json"), "utf8")
  );
  assert.equal(saved.status, "failed");
});

test("unfinished engine attempts stay invisible and shutdown flush cannot delay the settled result past two seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-deadline-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let enterPhase, finishPhase, enterFlush;
  const phaseEntered = new Promise((resolve) => {
    enterPhase = resolve;
  });
  const flushEntered = new Promise((resolve) => {
    enterFlush = resolve;
  });
  const observations = [];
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
    }
  );
  await phaseEntered;
  assert.deepEqual(observations, []);
  const unfinished = JSON.parse(
    await readFile(join(directory, "deadline.json"), "utf8")
  );
  assert.equal(unfinished.history[0].status, "started");
  assert.equal(unfinished.history[0].completedAt, undefined);
  finishPhase({ result: "question", questions: ["synthetic question"] });
  await flushEntered;
  assert.equal(closed, true);
  await assert.rejects(access(join(directory, "active-task.lock")));
  t.mock.timers.tick(1950);
  const state = await running;
  assert.equal(state.status, "needs-human");
  assert.equal(observations.length, 2);
});

test("CLI malformed opt-in preserves the disabled exit code and saved outcome", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const taskPath = join(directory, "task.json");
  await writeFile(
    taskPath,
    JSON.stringify({
      id: "cli-observation",
      input: { head: "1".repeat(40) },
      outcomes: {
        implementation: {
          result: "question",
          questions: ["synthetic question"],
        },
      },
    })
  );
  let disabledDiagnostic;
  for (const enabled of ["0", "1"]) {
    const stateDirectory = join(directory, enabled);
    const child = spawnSync(
      process.execPath,
      [
        "coordinator/cli.mjs",
        "run",
        "--task",
        taskPath,
        "--state-dir",
        stateDirectory,
      ],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          ...gitChildEnv(),
          LANGFUSE_ENABLED: enabled,
          LANGFUSE_BASE_URL: "PRIVATE",
          LANGFUSE_SECRET_KEY: "PRIVATE",
        },
        encoding: "utf8",
        timeout: 5000,
      }
    );
    assert.equal(child.error, undefined);
    assert.equal(child.status, 3, child.stderr);
    const saved = JSON.parse(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await readFile(join(stateDirectory, "cli-observation.json"), "utf8")
    );
    assert.equal(saved.status, "needs-human");
    assert.ok(!JSON.stringify(saved).includes("PRIVATE"));
    assert.ok(!child.stdout.includes("PRIVATE"));
    if (enabled === "0") disabledDiagnostic = child.stderr;
    else
      assert.equal(
        child.stderr,
        "Observations disabled: configuration\n" + disabledDiagnostic
      );
  }
});

test("model and checks sandbox environments never inherit host Langfuse configuration", () => {
  const previous = process.env.LANGFUSE_SECRET_KEY;
  process.env.LANGFUSE_SECRET_KEY = "PRIVATE";
  try {
    for (const hostTemp of [false, true]) {
      const options = nativeSandboxOptions({
        codexHome: "/auth",
        cacheDirectory: "/cache",
        runtimeDirectory: "/runtime",
        hostTemp,
      });
      assert.ok(!JSON.stringify(options).includes("PRIVATE"));
      assert.ok(
        !Object.keys(options.env).some((key) => key.startsWith("LANGFUSE_"))
      );
    }
  } finally {
    if (previous === undefined) delete process.env.LANGFUSE_SECRET_KEY;
    else process.env.LANGFUSE_SECRET_KEY = previous;
  }
});

test("disabled and malformed host configurations are no-ops with at most one fixed diagnostic", async () => {
  for (const env of [
    {},
    { LANGFUSE_ENABLED: "0" },
    { LANGFUSE_ENABLED: "1" },
    {
      LANGFUSE_ENABLED: "1",
      LANGFUSE_BASE_URL: "http://PRIVATE",
      LANGFUSE_PUBLIC_KEY: "PRIVATE",
      LANGFUSE_SECRET_KEY: "PRIVATE",
    },
  ]) {
    const diagnostics = [];
    const observer = createLangfuseObserver({
      env,
      diagnostic: (value) => diagnostics.push(value),
      transport() {
        assert.fail("disabled transport");
      },
    });
    observer.run(facts);
    observer.attempt(facts);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    assert.deepEqual(
      diagnostics,
      env.LANGFUSE_ENABLED === "1"
        ? ["Observations disabled: configuration"]
        : []
    );
  }
});

const facts = {
  runId: "11111111-1111-4111-8111-111111111111",
  invocationId: "22222222-2222-4222-8222-222222222222",
  start: "2026-01-01T00:00:00Z",
  end: "2026-01-01T00:00:02Z",
  phase: "checks",
  attempt: 1,
  outcome: "failed",
};
const spansIn = (bodies) =>
  bodies.flatMap((body) => body.resourceSpans[0].scopeSpans[0].spans);
const metadata = (span) =>
  Object.fromEntries(
    span.attributes.map(({ key, value }) => [
      key.replace("langfuse.observation.metadata.", ""),
      value.stringValue ?? value.intValue,
    ])
  );

test("engine recovery emits only new attempts and distinguishes repair and correction", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = {
    id: "recovery",
    request: "PRIVATE",
    input: { head: "1".repeat(40) },
  };
  const identity = { commit: "a".repeat(40), dirty: false };
  const bodies = [];
  const observer = () =>
    createObserver({ send: async (body) => bodies.push(body) });
  const first = await runTask(
    task,
    {
      async run(phase, context) {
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
    }
  );
  assert.equal(first.status, "checks-failed");
  const oldCount = first.history.length;
  const firstSpans = spansIn(bodies);
  assert.equal(metadata(firstSpans[0]).result_repair, "observed");
  bodies.length = 0;
  let checkCount = 0;
  const recovered = await runTask(
    task,
    {
      async run(phase, context) {
        if (phase === "checks")
          return ++checkCount === 1
            ? { result: "failed", findings: ["PRIVATE"] }
            : { result: "passed" };
        if (phase === "correction")
          return { result: "implemented", head: "3".repeat(40) };
        return { result: "approved", reviewedHead: context.head };
      },
    },
    directory,
    {
      observer: observer(),
      diagnosticsRunId: facts.invocationId,
      coordinatorIdentity: identity,
      resumeChecks: true,
    }
  );
  assert.equal(recovered.status, "human-review");
  const newSpans = spansIn(bodies);
  assert.equal(newSpans.length, recovered.history.length - oldCount + 1);
  assert.ok(newSpans.every((span) => span.traceId === firstSpans[0].traceId));
  assert.ok(
    newSpans.every((span) => metadata(span).invocation_kind === "recovery")
  );
  assert.equal(
    metadata(newSpans.find((span) => metadata(span).phase === "correction"))
      .correction,
    "yes"
  );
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
      join(tmpdir(), "factory-observer-failure-")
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
        }
      ),
      /runner failure/
    );
    const saved = JSON.parse(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await readFile(join(directory, "failure.json"), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.error, "runner failure");
    assert.equal(saved.history[0].status, "failed");
    assert.equal(closed, true);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(access(join(directory, "active-task.lock")));
    assert.ok(!JSON.stringify(saved).includes("PRIVATE"));
  }
});

test("a later invocation supplies the missing root without replaying children", async () => {
  const bodies = [];
  const first = createObserver({ send: async (body) => bodies.push(body) });
  first.attempt(facts);
  await first.flush();
  assert.deepEqual(
    spansIn(bodies).map((span) => span.name),
    ["factory.attempt"]
  );
  const later = createObserver({ send: async (body) => bodies.push(body) });
  later.run({
    ...facts,
    invocationId: "33333333-3333-4333-8333-333333333333",
    invocationKind: "recovery",
    outcome: "human-review",
  });
  await later.flush();
  const [child, root] = spansIn(bodies);
  assert.equal(root.traceId, child.traceId);
  assert.equal(root.spanId, child.parentSpanId);
  assert.notEqual(metadata(root).invocation_id, metadata(child).invocation_id);
  assert.equal(metadata(root).invocation_kind, "recovery");
  assert.equal(root.status, undefined);
});

test("complete envelopes contain only the closed structural and metadata allowlist", async () => {
  const bodies = [];
  const observer = createObserver({ send: async (body) => bodies.push(body) });
  observer.attempt({
    ...facts,
    phase: "PRIVATE",
    outcome: "PRIVATE",
    repair: "PRIVATE",
    input: "PRIVATE",
    output: "PRIVATE",
    error: "PRIVATE",
  });
  await observer.flush();
  const body = bodies[0];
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
    ].sort()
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
    ].sort()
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
    const diagnostics = [];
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
  const bodies = [];
  const observer = createObserver({
    limit: 2,
    send: async (body) => bodies.push(body),
  });
  for (let attempt = 1; attempt < 1000; attempt++)
    observer.attempt({ ...facts, attempt });
  observer.run(facts);
  await Promise.all([observer.flush(), observer.flush()]);
  assert.equal(bodies.length, 1);
  // One slot stays reserved for the root, which is emitted after the attempts.
  assert.deepEqual(
    spansIn(bodies).map((span) => span.name),
    ["factory.attempt", "factory.run"]
  );
});

test("stalled delivery aborts within the overall deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const observer = createObserver({
    send: (_, value) => {
      signal = value;
      return new Promise(() => {});
    },
  });
  observer.run(facts);
  const flushing = observer.flush();
  await Promise.resolve();
  t.mock.timers.tick(1800);
  await flushing;
  assert.equal(signal.aborted, true);
});

test("an unfinished best effort flush does not keep a child process alive", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {createObserver} from './coordinator/observation.mjs'; const observer = createObserver({send: () => new Promise(() => {})}); observer.run(${JSON.stringify(facts)}); observer.flush();`,
    ],
    {
      cwd: new URL("..", import.meta.url),
      env: gitChildEnv(),
      timeout: 2500,
      encoding: "utf8",
    }
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
});

test("host opt-in uses the v4 HTTP envelope and credentials stay out of repository environments", async () => {
  const env = {
    LANGFUSE_ENABLED: "1",
    LANGFUSE_BASE_URL: "https://cloud.langfuse.com",
    LANGFUSE_PUBLIC_KEY: "pk-synthetic",
    LANGFUSE_SECRET_KEY: "sk-synthetic",
    PATH: "/bin",
  };
  const calls = [];
  const observer = createLangfuseObserver({
    env,
    transport: async (...args) => calls.push(args),
  });
  observer.run({
    runId: "11111111-1111-4111-8111-111111111111",
    invocationId: "22222222-2222-4222-8222-222222222222",
    start: "2026-01-01",
    end: "2026-01-02",
    outcome: "failed",
  });
  await observer.flush();
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0][0],
    "https://cloud.langfuse.com/api/public/otel/v1/traces"
  );
  assert.equal(calls[0][1]["x-langfuse-ingestion-version"], "4");
  assert.equal(
    calls[0][1].authorization,
    "Basic " + Buffer.from("pk-synthetic:sk-synthetic").toString("base64")
  );
  assert.ok(!JSON.stringify(calls[0][2]).includes("synthetic"));
  assert.deepEqual(gitChildEnv(env), { PATH: "/bin" });
  const diagnostics = [];
  const disabled = createLangfuseObserver({
    env: { ...env, LANGFUSE_BASE_URL: "https://PRIVATE@bad/path" },
    diagnostic: (value) => diagnostics.push(value),
    transport: () => assert.fail("must not send"),
  });
  disabled.run({});
  await disabled.flush();
  assert.deepEqual(diagnostics, ["Observations disabled: configuration"]);
});

test("engine observes persisted attempts and flushes after cleanup and lease release", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let closed = false;
  const sent = [];
  const observer = createObserver({
    send: async (body) => {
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
    }
  );
  const saved = JSON.parse(
    await readFile(join(directory, "private-task.json"), "utf8")
  );
  const spans = sent.flatMap(
    (body) => body.resourceSpans[0].scopeSpans[0].spans
  );
  assert.equal(spans.length, 2);
  assert.equal(
    spans[0].startTimeUnixNano,
    String(BigInt(Date.parse(saved.history[0].at)) * 1000000n)
  );
  assert.equal(
    spans[0].endTimeUnixNano,
    String(BigInt(Date.parse(saved.history[0].completedAt)) * 1000000n)
  );
  assert.equal(
    spans[1].endTimeUnixNano,
    String(BigInt(Date.parse(state.finishedAt)) * 1000000n)
  );
  assert.ok(!JSON.stringify(sent).includes("PRIVATE"));
});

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
