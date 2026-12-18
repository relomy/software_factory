import { randomUUID } from "node:crypto";
import {
  createLangfuseObserver,
  traceIdForRun,
} from "../coordinator/observation.ts";
import { verifySmokeTrace } from "./langfuse-smoke-verify.ts";

// Live smoke for #348. Not part of `npm test`: it needs the host Langfuse variables and the network.
// It sends one synthetic Codex-shaped run, then finds it again by Run ID through the Observations v2 API,
// the same read the docs give a verifier. It prints the Run ID, trace ID and pass/fail names only.
const required = [
  "LANGFUSE_ENABLED",
  "LANGFUSE_BASE_URL",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
];
const missing = required.filter((name) => !process.env[name]);
if (missing.length || process.env.LANGFUSE_ENABLED !== "1") {
  console.error(
    `Missing host configuration: ${missing.join(", ") || "LANGFUSE_ENABLED must be 1"}`,
  );
  process.exit(2);
}

const observer = createLangfuseObserver({
  diagnostic: (message) => console.error(message),
});
const runId = randomUUID();
const identity = {
  runId,
  invocationId: randomUUID(),
  invocationKind: "initial",
};
const at = (offsetMs: number) =>
  new Date(Date.now() - 4000 + offsetMs).toISOString();
const attempt = { ...identity, phase: "implementation", attempt: 1 };
const window = (from: number, to: number) => ({ start: at(from), end: at(to) });
observer.detail!({
  ...attempt,
  kind: "setup",
  scope: "model",
  sequence: 1,
  ...window(0, 100),
  outcome: "completed",
  exitCode: 0,
});
observer.detail!({
  ...attempt,
  kind: "turn",
  sequence: 1,
  ...window(200, 3200),
  outcome: "completed",
  coverage: "available",
});
observer.detail!({
  ...attempt,
  kind: "action",
  turn: 1,
  sequence: 1,
  action: "acceptance-check",
  timing: "call-to-result",
  ...window(1000, 1300),
  outcome: "completed",
  exitCode: 0,
});
observer.detail!({
  ...attempt,
  kind: "check",
  scope: "head",
  sequence: 1,
  ...window(3300, 3500),
  outcome: "completed",
  exitCode: 0,
});
observer.attempt({
  ...attempt,
  ...window(0, 3500),
  outcome: "completed",
  repair: "not-observed",
});
observer.run({ ...identity, ...window(0, 3500), outcome: "human-review" });
// A bounded foreground window for this explicit sender only.
const keepAlive = setTimeout(() => {}, 1900);
try {
  await observer.flush();
} finally {
  clearTimeout(keepAlive);
}

const traceId = traceIdForRun(runId);
console.log(`Run ID: ${runId}`);
console.log(`Trace ID: ${traceId}`);

const base = new URL(process.env.LANGFUSE_BASE_URL!).origin;
const authorization = `Basic ${Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString("base64")}`;
const query = new URLSearchParams({
  traceId,
  fromStartTime: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  toStartTime: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  limit: "128",
  fields: "core,basic,metadata",
});
async function read() {
  const response = await fetch(`${base}/api/public/v2/observations?${query}`, {
    headers: { authorization },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`read status ${response.status}`);
  const body = await response.json();
  return { data: body?.data, cursor: body?.meta?.cursor };
}

// Ingestion is asynchronous, so poll for a bounded time before declaring the trace absent.
let result: ReturnType<typeof verifySmokeTrace> = { ok: false, checks: [] };
let cursor;
let count = 0;
let readError;
for (let tryNumber = 1; tryNumber <= 12 && !result.ok; tryNumber++) {
  if (tryNumber > 1)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polling waits between reads by design.
    await new Promise((resolve) => setTimeout(resolve, 5000));
  try {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each poll depends on the previous one failing.
    const page = await read();
    readError = undefined;
    cursor = page.cursor;
    count = Array.isArray(page.data) ? page.data.length : 0;
    result = verifySmokeTrace(page.data);
  } catch (error) {
    readError = error instanceof Error ? error.message : "read failed";
  }
}
console.log(`Observations read: ${count}${cursor ? " (partial: cursor)" : ""}`);
if (readError) console.log(`Last read error: ${readError}`);
for (const check of result.checks)
  console.log(`${check.ok ? "PASS" : "FAIL"}: ${check.name}`);
console.log(result.ok ? "Live smoke: PASS" : "Live smoke: FAIL");
process.exit(result.ok ? 0 : 1);
