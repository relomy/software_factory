import { createHash } from "node:crypto";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const phases = new Set(["implementation", "checks", "review", "correction"]);
const outcomes = new Set([
  "started",
  "completed",
  "failed",
  "human-review",
  "needs-human",
  "checks-failed",
  "unknown",
]);
const hash = (domain, ...parts) =>
  createHash("sha256")
    .update(JSON.stringify([domain, ...parts]))
    .digest("hex");
const attr = (key, value) => ({
  key,
  value:
    typeof value === "number"
      ? { intValue: String(value) }
      : { stringValue: value },
});

// This adapter only accepts structured facts; it never serializes the supplied object.
export function createObserver({ send, limit = 128 } = {}) {
  const queue = [];
  function observe(kind, facts) {
    if (!uuid.test(facts.runId ?? "") || !uuid.test(facts.invocationId ?? ""))
      return;
    const start = Date.parse(facts.start),
      end = Date.parse(facts.end);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start <= 0 ||
      end < start
    )
      return;
    if (
      kind === "attempt" &&
      (!Number.isInteger(facts.attempt) ||
        facts.attempt < 1 ||
        facts.attempt > 10000)
    )
      return;
    const phase = phases.has(facts.phase) ? facts.phase : "other";
    const outcome = outcomes.has(facts.outcome) ? facts.outcome : "unknown";
    const traceId = hash("trace", facts.runId).slice(0, 32);
    const root = hash("root", facts.runId).slice(0, 16);
    const metadata = {
      schema_version: 1,
      observation_kind: kind,
      run_id: hash("run", facts.runId).slice(0, 32),
      invocation_id: hash("invocation", facts.invocationId).slice(0, 32),
      correlation_status: "known",
      invocation_kind: ["initial", "recovery"].includes(facts.invocationKind)
        ? facts.invocationKind
        : "unknown",
      outcome,
    };
    if (kind === "attempt")
      Object.assign(metadata, {
        attempt_id: hash(
          "attempt-correlation",
          facts.runId,
          phase,
          facts.attempt
        ).slice(0, 32),
        phase,
        attempt_number: facts.attempt,
        result_repair: ["observed", "not-observed"].includes(facts.repair)
          ? facts.repair
          : "unknown",
        correction: phase === "correction" ? "yes" : "no",
      });
    const span = {
      traceId,
      spanId:
        kind === "run"
          ? root
          : hash(
              "attempt-span",
              facts.runId,
              facts.invocationId,
              phase,
              facts.attempt
            ).slice(0, 16),
      ...(kind === "attempt" ? { parentSpanId: root } : {}),
      name: `factory.${kind}`,
      kind: 1,
      startTimeUnixNano: (BigInt(start) * 1000000n).toString(),
      endTimeUnixNano: (BigInt(end) * 1000000n).toString(),
      attributes: [
        attr("langfuse.observation.type", "span"),
        attr("langfuse.trace.name", "software-factory"),
        ...Object.entries(metadata).map(([key, value]) =>
          attr(`langfuse.observation.metadata.${key}`, value)
        ),
      ],
      ...(outcome === "failed" || outcome === "checks-failed"
        ? { status: { code: 2 } }
        : {}),
    };
    if (queue.length < limit) queue.push(span);
  }
  return {
    run: (facts) => observe("run", facts),
    attempt: (facts) => observe("attempt", facts),
    async flush() {
      if (!queue.length || typeof send !== "function") return;
      const body = {
        resourceSpans: [
          {
            resource: {
              attributes: [attr("service.name", "software-factory")],
            },
            scopeSpans: [{ spans: queue.splice(0) }],
          },
        ],
      };
      const controller = new AbortController();
      let timer;
      try {
        await Promise.race([
          Promise.resolve().then(() => send(body, controller.signal)),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve();
            }, 1900);
            timer.unref();
          }),
        ]);
      } catch {
        /* Observations never decide a run's outcome. */
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
