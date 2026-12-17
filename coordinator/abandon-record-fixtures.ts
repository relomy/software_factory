// The saved records and abandonment events the abandonment tests read, parsed with the engine's own shape parsers:
// a test reads a nested field only once its parent has been checked to be an object or a list. Not a test file.
import { fields, list, open } from "./shape-parsers.ts";

/** A saved engine or Explore record: its events and history are lists of objects, every other field `unknown`. */
export function savedRecord(raw: string) {
  const record = fields(JSON.parse(raw), "the record");
  return open(record, {
    events: list(record.events, "events", fields),
    history: list(record.history, "history", fields),
  });
}

/** An `operator-abandoned` event, with the execution, prior outcome and attestation it records. */
export function operatorEvent(value: unknown) {
  const event = fields(value, "the event");
  return open(event, {
    execution: fields(event.execution, "the event's execution"),
    prior: fields(event.prior, "the event's prior outcome"),
    attestation: fields(event.attestation, "the event's attestation"),
  });
}

/** A run repository as a resumed run reopens it: an object that names its current head. */
export function hasCurrentHead(
  value: unknown,
): value is { currentHead: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "currentHead" in value &&
    typeof value.currentHead === "string"
  );
}

/** The first task `status --json` prints. */
export function statusTask(output: string) {
  const [task] = list(
    fields(JSON.parse(output), "status").tasks,
    "tasks",
    fields,
  );
  return fields(task, "the first task");
}

/** The first task `status --json` prints for an abandoned execution: its saved outcome and the operator decision. */
export function abandonedStatusTask(output: string) {
  const task = statusTask(output);
  return open(task, {
    saved: fields(task.saved, "saved"),
    operatorAbandonment: fields(
      task.operatorAbandonment,
      "operatorAbandonment",
    ),
  });
}
