// Checks the observations read back from Langfuse for the live smoke's synthetic Codex trace.
// Only closed values are compared; nothing here sees or prints credentials or raw responses.

// The fields of a Langfuse observation the checks read.
export interface Observation {
  id?: string;
  name?: string;
  parentObservationId?: string;
  metadata?: Record<string, unknown>;
}

type MaybeObservation = Observation | null | undefined;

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
