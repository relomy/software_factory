import { createHash } from "node:crypto";
import { request } from "node:https";
import { codexActionNames } from "./codex-actions.mjs";

const noop = Object.freeze({ run() {}, attempt() {}, async flush() {} });

// No shared agent, retries, redirects, response capture or automatic instrumentation.
function sendHttp(endpoint, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      endpoint,
      {
        method: "POST",
        agent: false,
        signal,
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (response) => {
        response.destroy();
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error("delivery"));
      }
    );
    req.on("socket", (socket) => socket.unref());
    req.on("error", reject);
    req.end(payload);
  });
}

export function createLangfuseObserver({
  env = process.env,
  transport = sendHttp,
  diagnostic = () => {},
} = {}) {
  if (env.LANGFUSE_ENABLED !== "1") return noop;
  let reported = false;
  const report = (category) => {
    if (reported) return;
    reported = true;
    try {
      diagnostic(`Observations disabled: ${category}`);
    } catch {}
  };
  let base;
  try {
    base = new URL(env.LANGFUSE_BASE_URL);
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      base.pathname !== "/"
    )
      throw new Error();
    for (const key of [env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY])
      if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(key))
        throw new Error();
  } catch {
    report("configuration");
    return noop;
  }
  const endpoint = `${base.origin}/api/public/otel/v1/traces`;
  const headers = {
    authorization: `Basic ${Buffer.from(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`).toString("base64")}`,
    "x-langfuse-ingestion-version": "4",
  };
  return createObserver({
    send: (body, signal) => transport(endpoint, headers, body, signal),
    diagnostic: () => report("delivery"),
  });
}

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
export function traceIdForRun(runId) {
  if (typeof runId !== "string" || !uuid.test(runId))
    throw new Error("Expected a Run ID UUID");
  return hash("trace", runId).slice(0, 32);
}

const detailKinds = new Set(["setup", "check", "turn", "action"]);
const ordinal = (value) =>
  Number.isInteger(value) && value >= 1 && value <= 10000;
function detailMetadata(facts) {
  if (!detailKinds.has(facts.kind) || !ordinal(facts.sequence)) return null;
  const metadata = { sequence: facts.sequence };
  if (facts.kind === "action") {
    if (![1, 2].includes(facts.turn)) return null;
    metadata.turn = facts.turn;
    metadata.action = codexActionNames.includes(facts.action)
      ? facts.action
      : "unknown";
    metadata.timing =
      facts.timing === "call-to-result" ? facts.timing : "unknown";
  } else if (facts.kind === "turn") {
    metadata.action_coverage =
      facts.coverage === "available" ? "available" : "unknown";
  } else {
    if (!["head", "baseline", "model"].includes(facts.scope)) return null;
    metadata.scope = facts.scope;
  }
  if (
    Number.isInteger(facts.exitCode) &&
    facts.exitCode >= 0 &&
    facts.exitCode <= 255
  )
    metadata.exit_code = facts.exitCode;
  return metadata;
}
const attr = (key, value) => ({
  key,
  value:
    typeof value === "number"
      ? { intValue: String(value) }
      : { stringValue: value },
});

// This adapter only accepts structured facts; it never serializes the supplied object.
export function createObserver({
  send,
  limit = 128,
  diagnostic = () => {},
} = {}) {
  const queue = [];
  const capacity = Number.isInteger(limit)
    ? Math.max(0, Math.min(limit, 128))
    : 128;
  let flushing;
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
    if (kind !== "run" && !ordinal(facts.attempt)) return;
    const phase = phases.has(facts.phase) ? facts.phase : "other";
    const outcome = outcomes.has(facts.outcome) ? facts.outcome : "unknown";
    const traceId = traceIdForRun(facts.runId);
    const root = hash("root", facts.runId).slice(0, 16);
    const attemptSpan = hash(
      "attempt-span",
      facts.runId,
      facts.invocationId,
      phase,
      facts.attempt
    ).slice(0, 16);
    const detail = kind === "detail" ? detailMetadata(facts) : null;
    if (kind === "detail" && !detail) return;
    const name = detail ? facts.kind : kind;
    const turnSpan = (sequence) =>
      hash("turn", attemptSpan, sequence).slice(0, 16);
    const metadata = {
      schema_version: detail ? 2 : 1,
      observation_kind: name,
      run_id: hash("run", facts.runId).slice(0, 32),
      invocation_id: hash("invocation", facts.invocationId).slice(0, 32),
      correlation_status: "known",
      invocation_kind: ["initial", "recovery"].includes(facts.invocationKind)
        ? facts.invocationKind
        : "unknown",
      outcome,
    };
    if (kind !== "run")
      Object.assign(metadata, {
        attempt_id: hash(
          "attempt-correlation",
          facts.runId,
          phase,
          facts.attempt
        ).slice(0, 32),
        phase,
        attempt_number: facts.attempt,
      });
    if (detail) Object.assign(metadata, detail);
    if (kind === "attempt")
      Object.assign(metadata, {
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
          : kind === "attempt"
            ? attemptSpan
            : name === "turn"
              ? turnSpan(detail.sequence)
              : hash(
                  name,
                  attemptSpan,
                  detail.scope ?? null,
                  detail.turn ?? null,
                  detail.sequence
                ).slice(0, 16),
      ...(kind !== "run"
        ? {
            parentSpanId:
              kind === "attempt"
                ? root
                : name === "action"
                  ? turnSpan(detail.turn)
                  : attemptSpan,
          }
        : {}),
      name: `factory.${name}`,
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
    if (queue.length < capacity) queue.push(span);
  }
  return {
    run: (facts) => observe("run", facts),
    attempt: (facts) => observe("attempt", facts),
    detail: (facts) => observe("detail", facts),
    flush() {
      flushing ??= deliver();
      return flushing;
    },
  };
  async function deliver() {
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
        Promise.resolve().then(() => {
          if (Buffer.byteLength(JSON.stringify(body)) > 256 * 1024) return;
          return send(body, controller.signal);
        }),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve();
          }, 1800);
          timer.unref();
        }),
      ]);
    } catch {
      try {
        diagnostic();
      } catch {}
    } finally {
      clearTimeout(timer);
    }
  }
}
