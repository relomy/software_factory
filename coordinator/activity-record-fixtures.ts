// The run records, printed run summaries and label requests the activity tests read, parsed with the engine's own
// shape parsers: a test reads a nested field only once its parent has been checked to be an object or a list. Not a
// test file.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fields, list, open, text } from "./shape-parsers.ts";
import type { Parse } from "./shape-parsers.ts";

// A field a record may leave out or save as null: parsed when present, and kept as it was otherwise, so a test that
// rewrites a parsed record saves it unchanged.
const optional = <T>(value: unknown, at: string, parse: Parse<T>) =>
  value === undefined || value === null ? value : parse(value, at);

/** An activity attempt: its label diagnostics, `sync` and `attentionSync`, are objects when present. */
function activityAttempt(value: unknown, at: string) {
  const attempt = fields(value, at);
  return open(attempt, {
    sync: optional(attempt.sync, `${at}.sync`, fields),
    attentionSync: optional(
      attempt.attentionSync,
      `${at}.attentionSync`,
      fields,
    ),
  });
}

/** The summary `run` prints for an ended run: `activity` is an attempt when present; every other field is `unknown`. */
export function runSummary(output: string | undefined) {
  assert.ok(output !== undefined, "the run printed no summary");
  const summary = fields(JSON.parse(output), "the summary");
  return open(summary, {
    activity: optional(summary.activity, "activity", activityAttempt),
  });
}

/**
 * A saved run record: `activity` and each `activityHistory` entry are attempts when present, `events` is a list of
 * objects, and every other field is `unknown`.
 */
export function activityRecord(value: unknown) {
  const record = fields(value, "the record");
  return open(record, {
    activity: optional(record.activity, "activity", activityAttempt),
    activityHistory: optional(
      record.activityHistory,
      "activityHistory",
      (history, at) => list(history, at, activityAttempt),
    ),
    events: list(record.events, "events", fields),
  });
}

/** A saved run record as the tests read it. */
export type ActivityRecord = ReturnType<typeof activityRecord>;

/** A saved run record read as JSON text. */
export const parseRecord = (raw: string) => activityRecord(JSON.parse(raw));

/** The saved record of task `id` in `stateDirectory`. */
export async function savedRecord(stateDirectory: string, id: string) {
  return parseRecord(
    await readFile(join(stateDirectory, `${id}.json`), "utf8"),
  );
}

/** The request a fake tracker's add or remove hook receives: the label it changes and the transport's signal. */
export function labelChange(request: unknown) {
  const change = fields(request, "the label request");
  const { signal } = change;
  assert.ok(
    signal instanceof AbortSignal,
    "the label request carries a signal",
  );
  return { label: text(change.label, "label"), signal };
}
