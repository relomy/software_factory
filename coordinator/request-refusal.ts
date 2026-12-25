// A refused request, as the operator reads it: the closed next action per refusal code (shared with the Actions
// summary) and one factory-marked issue comment per refused Implement request (ADR 0009, "Amendment (a routing refusal
// leaves one issue comment)") or Explore model refusal. A refusal makes at most two GitHub writes, the comment and,
// when the owner must act, the `agent:needs-attention` label (`REFUSAL_LABEL`); a routing input that could not be read
// gets the label only. Both go through the run's own writer session; when it cannot write, the refusal stays in the
// failed run. A run that fails before it starts is not a refusal: `reportUnstartedRun` adds `agent:needs-attention`
// to its issue through the same session and writes no comment.
import { resolveActivityScope } from "./activity.ts";
import { leaseCovers, listLeases } from "./lease.ts";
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
    "A person publishes the retained commit from the run report, or opens a new issue; editing this issue does not lift the refusal.",
  "open-blocker":
    "Close the open blockers or remove the blocked-by relationship, then request again.",
  "blockers-unreadable":
    "Inspect the blocker read on the factory host, then request again.",
  "model-not-allowed":
    "Fix or remove the `Model:` entry on the issue body's last line, then request again.",
} as const satisfies Record<string, string>;

/** The closed set of refusal codes a summary or comment may name. */
export type RefusalCode = keyof typeof REQUEST_NEXT_ACTION;

/** The refusal codes of a Review request, which name a pull request and post no comment. */
type ReviewRefusalCode =
  | "untrusted-author"
  | "not-open"
  | "cross-repository"
  | "unverified-marker";

/**
 * What each refusal leaves on the issue: `agent:needs-attention` when the owner must act (change something before the
 * same request can succeed, or see that the factory could not read an input and nothing retries the request), nothing
 * when the request only has to wait. A refusal never touches the labels of a run that is
 * in progress (`running`). The review codes name a pull request, which the issue alert does not read, so they leave none.
 */
export const REFUSAL_LABEL = {
  "no-new-input": "agent:needs-attention",
  "cap-reached": "agent:needs-attention",
  running: null,
  "human-review": null,
  published: "agent:needs-attention",
  "cleanup-unconfirmed": "agent:needs-attention",
  "unavailable-record": "agent:needs-attention",
  "routing-input-unavailable": "agent:needs-attention",
  "not-retryable": "agent:needs-attention",
  "publication-recovery": "agent:needs-attention",
  "workflow-files-need-human": "agent:needs-attention",
  "open-blocker": null,
  "blockers-unreadable": "agent:needs-attention",
  "model-not-allowed": "agent:needs-attention",
  "untrusted-author": null,
  "not-open": null,
  "cross-repository": null,
  "unverified-marker": null,
} as const satisfies Record<RefusalCode | ReviewRefusalCode, string | null>;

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
  /** The repository of the issue, which the label write names. */
  repo: string;
  /** The saved run the request was refused against; null when the record names none. */
  runId: string | null;
  issue: number;
  /** `false` for a routing input that could not be read, which leaves the label only (ADR 0009). */
  comment?: false;
}

export type RefusalCommentStatus =
  | "posted"
  | "already-present"
  | "skipped"
  | "failed";

/** The issue comments and labels, as far as the refusal reads and writes them: the writer's tracker. */
interface CommentClient {
  addIssueLabel?(request: {
    repo: string;
    issue: number;
    label: string;
  }): Promise<unknown>;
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
 * repeated label does not stack comments (`comment: false` posts none), then adds the code's label, whether or not the
 * comment was posted. `tracker` opens the run's writer on demand: when it cannot open, nothing is written and the
 * refusal stays in the failed run's step summary. Never throws, so it cannot hide the refusal it reports.
 */
export async function reportRequestRefusal(
  facts: RequestRefusalFacts,
  tracker: () => Promise<unknown>,
): Promise<RefusalCommentStatus> {
  let client: CommentClient;
  try {
    client = commentClientOf(await tracker());
  } catch {
    if (facts.comment !== false)
      console.error("Could not post the request refusal comment on the issue");
    // The same writer would have added the label, so its repair is by hand too.
    const label = REFUSAL_LABEL[closedRefusalCode(facts.code)];
    if (label !== null) console.error(labelRepair(label, facts.issue));
    return "failed";
  }
  const status =
    facts.comment === false
      ? "skipped"
      : await postRefusalComment(facts, client);
  await labelRefusal(facts, client);
  return status;
}

async function postRefusalComment(
  facts: RequestRefusalFacts,
  client: CommentClient,
): Promise<RefusalCommentStatus> {
  try {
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

const labelRepair = (label: string, issue: number) =>
  `Could not add the ${label} label to issue #${issue}; add it in GitHub by hand`;

// A refusal the owner must act on leaves `agent:needs-attention`; a failed write only warns, with the repair by hand.
async function labelRefusal(facts: RequestRefusalFacts, client: CommentClient) {
  const label = REFUSAL_LABEL[closedRefusalCode(facts.code)];
  if (label === null) return;
  await addLabel(facts, label, client);
}

async function addLabel(
  facts: Pick<RequestRefusalFacts, "repo" | "issue">,
  label: string,
  client: CommentClient,
) {
  try {
    if (typeof client.addIssueLabel !== "function")
      throw new Error("The writer has no issue label transport");
    await client.addIssueLabel({ repo: facts.repo, issue: facts.issue, label });
  } catch {
    console.error(labelRepair(label, facts.issue));
  }
}

// Where a run that failed before it started ran: only a managed run (the canonical state directory, as for any other
// label) that is not the fixture runner may leave a label; a run in another state directory touches none.
// A lease that covers the repository belongs to a run in progress, whose labels are not this request's to change; the
// run's own lease (`ownLease`) does not count.
interface UnstartedScope {
  stateDirectory: string;
  canonicalDirectory: string;
  fixture: boolean;
  ownLease?: boolean;
}

async function mayLabelUnstarted(
  { stateDirectory, canonicalDirectory, fixture, ownLease }: UnstartedScope,
  repo: string,
) {
  if (fixture) return false;
  if (
    !(await resolveActivityScope({ stateDirectory, canonicalDirectory }))
      .managed
  )
    return false;
  return (
    ownLease === true ||
    !(await listLeases(stateDirectory)).some(({ path }) =>
      leaseCovers(path, repo),
    )
  );
}

/**
 * A request that failed before its run started (no refusal chose a label, so none was written): its request is
 * consumed and nothing retries it, so it leaves `agent:needs-attention` and no comment, when its scope allows (`mayLabelUnstarted`: the canonical state directory, no run holding the lease). `tracker`
 * opens the run's writer on demand; when it cannot open, the manual repair is logged. Never throws, so it cannot hide the failure.
 */
export async function reportUnstartedRun(
  facts: Pick<RequestRefusalFacts, "repo" | "issue">,
  tracker: () => Promise<unknown>,
  scope: UnstartedScope,
): Promise<void> {
  const label = "agent:needs-attention";
  try {
    if (!(await mayLabelUnstarted(scope, facts.repo))) return;
  } catch {
    return;
  }
  let client: CommentClient;
  try {
    client = commentClientOf(await tracker());
  } catch {
    console.error(labelRepair(label, facts.issue));
    return;
  }
  await addLabel(facts, label, client);
}
