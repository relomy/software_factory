// When a run was requested and when the coordinator started it: the two times its record's `queuedSeconds` and
// `runSeconds` are measured from (coordinator/README.md "Run record"). The process entry point starts them and `main` fills in the
// request's, so a run that ends before the engine saves anything still has them for its fallback record.
import type { RunRequest } from "./run-record.ts";
import { fields, text } from "./shape-parsers.ts";
import { REQUEST_EVENT_OPERATION } from "./writer-failure.ts";

// A request that waits on GitHub longer than this goes on without its queue wait.
const READ_LIMIT_MS = 10_000;
const EVENT_ID = /^[1-9]\d{0,15}$/u;

/** The times as a run saves them, ISO 8601. */
export interface RunTiming {
  startedAt: string;
  /** When the request label was added; null when no label event applies to this run or it could not be read. */
  requestedAt: string | null;
}

export function startRunTiming(): RunTiming {
  return { startedAt: new Date().toISOString(), requestedAt: null };
}

type EventReader = (
  args: string[],
  options: { operation: string; signal: AbortSignal },
) => Promise<string>;

/**
 * When the label that requested this run was added: the `created_at` of the event the forwarder named. The label itself
 * is deleted before the coordinator starts, so only the event can say. An automatic Review inherits the event of the
 * Implement run before it, so an event for another number or label is null, not this run's wait. Never rejects.
 */
export async function readRequestedAt(
  eventId: string | undefined,
  { operation, repository, number }: RunRequest,
  gh: EventReader,
): Promise<string | null> {
  if (
    !eventId ||
    !EVENT_ID.test(eventId) ||
    !repository ||
    number === null ||
    (operation !== "implement" &&
      operation !== "review" &&
      operation !== "explore")
  )
    return null;
  try {
    // GitHub REST "Get an issue event": `GET /repos/{owner}/{repo}/issues/events/{event_id}`
    // (https://docs.github.com/en/rest/issues/events#get-an-issue-event). A pull request's label events are issue events.
    const event = fields(
      JSON.parse(
        await gh(["api", `repos/${repository}/issues/events/${eventId}`], {
          operation: REQUEST_EVENT_OPERATION,
          signal: AbortSignal.timeout(READ_LIMIT_MS),
        }),
      ),
      "the event",
    );
    const createdAt = text(event.created_at, "created_at");
    if (Number.isNaN(Date.parse(createdAt)))
      throw new Error("created_at is not a time");
    return event.event === "labeled" &&
      fields(event.label, "label").name === `agent:${operation}` &&
      fields(event.issue, "issue").number === number
      ? createdAt
      : null;
  } catch {
    console.error(
      "The request's label event could not be read; the run record has no queue wait",
    );
    return null;
  }
}
