// Shared fixture of the observation tests: valid lifecycle facts, the spans of delivered envelopes and a span's
// metadata, with the shapes the tests read of delivered envelopes and of saved runs, and the observer as fixtures with
// foreign fields call it. Not a test file.
import type { ObservationFacts } from "./observation.ts";

/** An OTLP span as the observer delivers it, as far as these tests read it. */
export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  status?: { code: number };
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: {
    key: string;
    value: { stringValue?: string; intValue?: string };
  }[];
}

/** One envelope the observer delivers: a resource with one scope of spans. */
export interface Envelope {
  resourceSpans: [{ resource: unknown; scopeSpans: [{ spans: Span[] }] }];
}

/** Fields no observer knows, which the fixtures pass to show that it drops them. */
interface ForeignFields {
  command?: string;
  error?: string;
  input?: string;
  output?: string;
  secret?: string;
}

/** An observer as those fixtures call it. Production callers keep the closed `ObservationFacts`. */
export interface ForeignFieldsObserver {
  run(facts: ObservationFacts): void;
  attempt(facts: ObservationFacts & ForeignFields): void;
  detail(facts: ObservationFacts & ForeignFields): void;
  flush(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** One attempt of a saved run's history. */
interface HistoryEntry {
  status: string;
  at: string;
  completedAt?: string;
}

/** The fields of a saved run these tests read; its history has at least one attempt. */
export interface SavedObservationRun {
  status: string;
  error?: unknown;
  history: [HistoryEntry, ...HistoryEntry[]];
}

const isHistoryEntry = (value: unknown): value is HistoryEntry =>
  isRecord(value) &&
  typeof value.status === "string" &&
  typeof value.at === "string" &&
  (value.completedAt === undefined || typeof value.completedAt === "string");

// A saved run read back as JSON is checked here before a test reads its status and history.
export function isSavedRun(value: unknown): value is SavedObservationRun {
  return (
    isRecord(value) &&
    typeof value.status === "string" &&
    Array.isArray(value.history) &&
    value.history.length > 0 &&
    value.history.every(isHistoryEntry)
  );
}

export const facts = {
  runId: "11111111-1111-4111-8111-111111111111",
  invocationId: "22222222-2222-4222-8222-222222222222",
  start: "2026-01-01T00:00:00Z",
  end: "2026-01-01T00:00:02Z",
  phase: "checks",
  attempt: 1,
  outcome: "failed",
};
export const spansIn = (bodies: Envelope[]) =>
  bodies.flatMap((body) => body.resourceSpans[0].scopeSpans[0].spans);
export const metadata = (span: Span) =>
  Object.fromEntries(
    span.attributes.map(({ key, value }) => [
      key.replace("langfuse.observation.metadata.", ""),
      value.stringValue ?? value.intValue,
    ]),
  );
