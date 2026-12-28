// Checks the observations read back from Langfuse for the live smoke's synthetic Codex trace.
// Only closed values are compared; nothing here sees or prints credentials or raw responses.

// The fields of a Langfuse observation the checks read. The API types them as strings and lets some be null; the
// checks only compare them, so they stay unknown.
export interface Observation {
  id?: unknown;
  name?: unknown;
  parentObservationId?: unknown;
  metadata?: Record<string, unknown>;
}

type MaybeObservation = Observation | null | undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readObservation = (item: unknown): Observation | null =>
  isRecord(item)
    ? {
        id: item.id,
        name: item.name,
        parentObservationId: item.parentObservationId,
        metadata: isRecord(item.metadata) ? item.metadata : undefined,
      }
    : null;

// One page of `GET /api/public/v2/observations`: `data` and `meta.cursor` of `ObservationsV2Response` in the Langfuse
// API reference (https://api.reference.langfuse.com). A body that is not that shape yields no observations.
export function parseObservationsPage(body: unknown) {
  const page = isRecord(body) ? body : {};
  const meta = isRecord(page.meta) ? page.meta : {};
  return {
    data: Array.isArray(page.data) ? page.data.map(readObservation) : undefined,
    cursor: meta.cursor,
  };
}

const prefix = "langfuse.observation.metadata.";
const field = (observation: MaybeObservation, key: string) => {
  const metadata = observation?.metadata;
  const value = metadata?.[key] ?? metadata?.[`${prefix}${key}`];
  return value === undefined ? undefined : String(value);
};

export function verifySmokeTrace(
  observations: MaybeObservation[] | null | undefined,
) {
  const list = Array.isArray(observations) ? observations : [];
  const named = (name: string) => list.filter((item) => item?.name === name);
  const [root] = named("factory.run");
  const [attempt] = named("factory.attempt");
  const [turn] = named("factory.turn");
  const [action] = named("factory.action");
  const [check] = named("factory.check");
  const [setup] = named("factory.setup");
  const checks = [
    ["root span", Boolean(root)],
    [
      "attempt under the root",
      Boolean(attempt) && attempt!.parentObservationId === root?.id,
    ],
    [
      "model setup under the attempt",
      field(setup, "scope") === "model" &&
        setup!.parentObservationId === attempt?.id,
    ],
    [
      "head check under the attempt",
      field(check, "scope") === "head" &&
        field(check, "outcome") === "completed" &&
        check!.parentObservationId === attempt?.id,
    ],
    ["turn under the attempt", turn?.parentObservationId === attempt?.id],
    [
      "recognized acceptance-check action under the turn",
      field(action, "action") === "acceptance-check" &&
        field(action, "outcome") === "completed" &&
        field(action, "exit_code") === "0" &&
        field(action, "timing") === "call-to-result" &&
        action!.parentObservationId === turn?.id,
    ],
  ].map(([name, ok]) => ({ name, ok: Boolean(ok) }));
  return { ok: checks.every((item) => item.ok), checks };
}
