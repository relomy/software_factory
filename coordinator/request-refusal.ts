// A refused request, as the operator reads it: the closed next action per refusal code (shared with the Actions
// summary) and one factory-marked issue comment per refused Implement request (ADR 0009, "Amendment (a routing refusal
// leaves one issue comment)") or Explore model refusal. The comment is the only GitHub write a refusal makes and goes
// through the run's own writer session; when that cannot post, the refusal stays in the failed run.
import { RUN_UUID } from "./execution-run.ts";
import { findByMarker } from "./markers.ts";

// The marker prefix is also how a retry tells a refusal comment from new operator input (`commentsChanged`).
export const REFUSAL_MARKER_PREFIX = "software-factory-request-refusal:";

export const REQUEST_NEXT_ACTION = {
  "no-new-input": "Post a comment on the issue, then request again.",
  "cap-reached": "Start a new task if more work is needed.",
  running: "Inspect the saved execution on the factory host.",
  "human-review": "Continue from the human review handoff.",
  published: "Start a new task if more work is needed.",
  "cleanup-unconfirmed":
    "Verify the execution and all children stopped before requesting again.",
  "unavailable-record": "Inspect the saved record on the factory host.",
  "routing-input-unavailable":
    "Inspect the routing diagnostic on the factory host.",
  "not-retryable": "Inspect the saved outcome on the factory host.",
  "publication-recovery":
    "Inspect the saved publication outcome on the factory host.",
  "workflow-files-need-human":
    "A person publishes the retained commit from the run report, or change the request so it does not touch `.github/workflows/`, then request again.",
  "open-blocker":
    "Close the open blockers or remove the blocked-by relationship, then request again.",
  "blockers-unreadable":
    "Inspect the blocker read on the factory host, then request again.",
  "model-not-allowed":
    "Fix or remove the `Model:` entry on the issue body's last line, then request again.",
} as const satisfies Record<string, string>;

/** The closed set of refusal codes a summary or comment may name. */
export type RefusalCode = keyof typeof REQUEST_NEXT_ACTION;

/** The code a summary or comment may name: a refusal outside the closed set reads as `not-retryable`. */
export function closedRefusalCode(code: string | undefined): RefusalCode {
  return code !== undefined && Object.hasOwn(REQUEST_NEXT_ACTION, code)
    ? (code as RefusalCode)
    : "not-retryable";
}

/** What a refused request is known by: its task, the saved run it was refused against and the closed code. */
export interface RequestRefusalFacts {
  code: string;
  /** The refusal's closed explanation, when the route decided it; absent for a refusal the engine raised. */
  message?: string | undefined;
  taskId: string;
  /** The saved run the request was refused against; null when the record names none. */
  runId: string | null;
  issue: number;
}

export type RefusalCommentStatus = "posted" | "already-present" | "failed";

/** The issue comments, as far as the refusal reads them: the writer's tracker. */
interface CommentClient {
  listComments(
    issue: number,
  ): Promise<readonly { id?: number; body?: string | null }[]>;
  createComment(issue: number, body: string): Promise<unknown>;
}

function refusalMarker({ taskId, runId, code }: RequestRefusalFacts) {
  const run = runId !== null && RUN_UUID.test(runId) ? runId : "unrecorded";
  return `<!-- ${REFUSAL_MARKER_PREFIX}${taskId}:${run}:${closedRefusalCode(code)} -->`;
}

/**
 * Closed text only: the code, its closed explanation and next action, never an error string or a path. The one request
 * value an explanation may repeat is a `Model:` entry of plain `provider/model` shape (`request-model.ts`).
 */
export function renderRefusalComment(facts: RequestRefusalFacts): string {
  const code = closedRefusalCode(facts.code);
  return [
    refusalMarker(facts),
    "",
    "## Factory request refused",
    "",
    "The factory did not start a run for this request. A refused request is not retried: request again (label or dispatch) after the next action.",
    "",
    `Refusal: \`${code}\``,
    ...(facts.message === undefined ? [] : [`Reason: ${facts.message}`]),
    `Next action: ${REQUEST_NEXT_ACTION[code]}`,
    "",
  ].join("\n");
}

function commentClientOf(tracker: unknown): CommentClient {
  const client = tracker as Partial<CommentClient> | null | undefined;
  if (
    typeof client?.listComments !== "function" ||
    typeof client.createComment !== "function"
  )
    throw new Error("The writer has no issue comment transport");
  return client as CommentClient;
}

/**
 * Posts the refusal comment unless one with the same marker (task, saved run and code) is already on the issue, so a
 * repeated label does not stack comments. `tracker` opens the run's writer on demand: when it cannot open or the
 * post fails, nothing else is attempted and the refusal stays in the failed run's step summary. Never throws, so it
 * cannot hide the refusal it reports.
 */
export async function reportRequestRefusal(
  facts: RequestRefusalFacts,
  tracker: () => Promise<unknown>,
): Promise<RefusalCommentStatus> {
  try {
    const client = commentClientOf(await tracker());
    const existing = findByMarker(
      await client.listComments(facts.issue),
      refusalMarker(facts),
    );
    if (existing) return "already-present";
    await client.createComment(facts.issue, renderRefusalComment(facts));
    return "posted";
  } catch {
    // No error text: it can carry GitHub response detail the closed summary keeps out.
    console.error("Could not post the request refusal comment on the issue");
    return "failed";
  }
}
