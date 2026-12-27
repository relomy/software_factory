import { githubRequestId } from "./github-request-id.ts";
import { redact } from "./redaction.ts";

/** The operation labels of a request's conversation lock (`request-lock.ts`), as `gh/conversation-lock.ts` attaches them. */
export const CONVERSATION_LOCK_OPERATIONS = {
  read: "read conversation lock",
  lock: "lock conversation",
} as const;
/** The operation labels of a review's inline comments, as `gh/pull-requests.ts` attaches them. */
export const INLINE_REVIEW_OPERATIONS = {
  files: "pull request files list",
  reviews: "pull request review list",
  post: "pull request review post",
} as const;
/** The operation label of the read of the event that requested a run, as `run-timing.ts` attaches it. */
export const REQUEST_EVENT_OPERATION = "read request event";
const ACTIVITY_LABEL_OPERATIONS = [
  "activity label read",
  "activity label existence read",
  "activity label add",
  "activity label remove",
];
const IN_PROGRESS = "agent:in-progress";
const NEEDS_ATTENTION = "agent:needs-attention";
const ACTIVITY_LABELS = [IN_PROGRESS, NEEDS_ATTENTION];
// The stops after which the credential still works: GitHub refused one request (403, an `issue is locked` comment
// among them) or failed it (5xx). A 401, a credential rejection, an expired token or a hook failure is not one.
const CLEANUP_STOPS = /^HTTP status (?:403|5\d\d)$/u;
// Constant labels a call site may attach to an `api` call so a failure names its operation.
// Only these exact strings are reported; anything else falls back to `api request`.
const API_OPERATION_LABELS = [
  "explore issue read",
  "explore reference read",
  // The tracker's issue and pull request comment calls (`gh/tracker.ts`), a review comment's among them.
  "issue comment list",
  "issue comment post",
  ...ACTIVITY_LABEL_OPERATIONS,
  // The forwarded-request receiver's calls (`scripts/forwarded-request.ts`).
  "read issue",
  // The same issue's rendered HTML, whose signed image addresses the run's inputs folder is downloaded from (`issue-images.ts`).
  "read issue images",
  // The label event that requested the run, read for its time (`run-timing.ts`).
  REQUEST_EVENT_OPERATION,
  // Review admission's read of the issue its pull request closes (`issue-fetcher.ts`).
  "read source issue",
  "read pull request",
  "read label events",
  "delete label",
  // A request's conversation lock (`request-lock.ts`).
  ...Object.values(CONVERSATION_LOCK_OPERATIONS),
  // A review's inline comments (`publication/inline-review.ts`).
  ...Object.values(INLINE_REVIEW_OPERATIONS),
];
// GitHub refusing the lock itself: no permission, a gone or archived conversation, or a conversation it cannot lock.
// The credential still works, so the run goes on; any other status (401, 5xx, a transport failure) still stops it.
/** The start of both errors the unattended session throws once its GitHub access has stopped. */
export const UNATTENDED_ACCESS_PREFIX = "Unattended GitHub access";
const REFUSED_LOCK_STATUSES = [403, 404, 410, 422];
// GitHub refusing a linked-reference read (a pull request the token cannot read, a gone or private target). The
// reference is then recorded as inaccessible and the run goes on; 401, 5xx and transport failures still stop it.
const REFUSED_REFERENCE_STATUSES = [403, 404, 410];
// What a failure's classifier reads from a runner error: every field may be absent or of another type at runtime.
export interface WriterFailure {
  exitCode?: number;
  code?: string;
  status?: number;
  message?: string;
  requestId?: unknown;
  githubMessage?: unknown;
  documentationUrl?: unknown;
}
export type WriterFailureInput = WriterFailure | null | undefined;

export function isMissingActivityLabel(
  error: WriterFailureInput,
  operation: string,
  label: string | undefined,
) {
  return (
    writerFailureReason(error) === "HTTP status 404" &&
    ACTIVITY_LABEL_OPERATIONS.includes(operation) &&
    ACTIVITY_LABELS.includes(label as string)
  );
}
/**
 * A stopped session can observe its own activity target, remove in-progress and add needs-attention (#972).
 * Match the exact requests the tracker sends, including stdin for the add. Operation labels are diagnostic metadata.
 */
export function isLabelCleanupAfterStop(
  stop: string | undefined,
  { repo, issue }: { repo: string; issue: number },
  args: string[],
  input: string | undefined,
) {
  if (!CLEANUP_STOPS.test(stop ?? "")) return false;
  const labels = `repos/${repo}/issues/${issue}/labels`;
  const matches = (...expected: string[]) =>
    args.length === expected.length &&
    expected.every((arg, index) => arg === args[index]);
  if (input !== undefined)
    return (
      matches("api", "--method", "POST", labels, "--input", "-") &&
      input === JSON.stringify({ labels: [NEEDS_ATTENTION] })
    );
  return (
    matches("api", `${labels}?per_page=100`, "--paginate", "--slurp") ||
    matches(
      "api",
      `repos/${repo}/labels/${encodeURIComponent(NEEDS_ATTENTION)}`,
    ) ||
    matches(
      "api",
      "--method",
      "DELETE",
      `${labels}/${encodeURIComponent(IN_PROGRESS)}`,
    )
  );
}
export function missingActivityLabelError() {
  // oxlint-disable-next-line eslint/preserve-caught-error -- The safe 404 metadata is preserved without raw transport fields or a cause.
  return Object.assign(new Error("GitHub returned HTTP status 404"), {
    status: 404,
  });
}
export function isRefusedConversationLock(
  error: WriterFailureInput,
  operation: string,
) {
  return (
    (Object.values(CONVERSATION_LOCK_OPERATIONS) as string[]).includes(
      operation,
    ) && REFUSED_LOCK_STATUSES.includes(error?.status as number)
  );
}
export function isRefusedReferenceRead(
  error: WriterFailureInput,
  operation: string,
) {
  return (
    operation === "explore reference read" &&
    REFUSED_REFERENCE_STATUSES.includes(error?.status as number)
  );
}
// Review admission's source issue read that finds nothing (a typo'd or stale closing reference): the credential still
// works, so the review falls back to its no-source path. Implement admission and the forwarded-request receiver read
// under `read issue`, where a 404 still stops the session. A 403, a 401 and 5xx stop it here too.
const MISSING_ISSUE_STATUSES = [404, 410];
export function isMissingIssueRead(
  error: WriterFailureInput,
  operation: string,
) {
  return (
    operation === "read source issue" &&
    MISSING_ISSUE_STATUSES.includes(error?.status as number)
  );
}
// A review's inline comments are best-effort, and its verdict is posted right after them: any failure of theirs leaves
// the session open, except one that rejects the credential itself.
export function isFailedInlineReview(
  error: WriterFailureInput,
  operation: string,
) {
  return (
    (Object.values(INLINE_REVIEW_OPERATIONS) as string[]).includes(operation) &&
    error?.status !== 401 &&
    writerFailureReason(error) !== "credential rejection"
  );
}
/**
 * Whether a failed call leaves the App session open, and how: `missing-label` (an absent activity label, thrown as a
 * 404), `refused` (a refused lock, reference read or missing source issue, thrown with the status only), `inline`
 * (a failed inline review call) or `request-event` (any failure of the read that only times the queue wait: a bad
 * credential stops the session at the next call). Undefined stops the session. `guardedGh` and the shared `fakeGh` both decide here.
 */
export function toleratedFailure(
  error: WriterFailureInput,
  operation: string,
  activityLabel: string | undefined,
): "missing-label" | "refused" | "inline" | "request-event" | undefined {
  if (isMissingActivityLabel(error, operation, activityLabel))
    return "missing-label";
  if (
    isRefusedConversationLock(error, operation) ||
    isRefusedReferenceRead(error, operation) ||
    isMissingIssueRead(error, operation)
  )
    return "refused";
  if (isFailedInlineReview(error, operation)) return "inline";
  if (operation === REQUEST_EVENT_OPERATION) return "request-event";
  return undefined;
}
export function refusedConversationLockError(error: WriterFailureInput) {
  // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe status crosses, never the raw error.
  return Object.assign(
    new Error(`GitHub returned HTTP status ${error?.status}`),
    { status: error?.status },
  );
}
export function safeWriterFailureReason(
  error: WriterFailureInput,
  operation: string,
) {
  const exit =
    Number.isInteger(error?.exitCode) &&
    error!.exitCode! >= 0 &&
    error!.exitCode! <= 255
      ? error!.exitCode
      : "unknown";
  const category =
    (
      {
        __proto__: null as never,
        ENOENT: "unavailable",
        EACCES: "unavailable",
        ETIMEDOUT: "timeout",
        ABORT_ERR: "aborted",
      } as Record<string, string | undefined>
    )[error?.code as string] ??
    (exit !== "unknown" ? "process-exit" : "command-failure");
  const reason = writerFailureReason(error);
  if (reason === undefined)
    return `gh ${operation}; category=${category}; exit=${exit}`;
  // A closed reason leads; the operation and GitHub's request ID, when the runner read a well-formed one, follow.
  const requestId = githubRequestId(error?.requestId);
  return `${reason}; gh ${operation}${requestId ? `; request-id=${requestId}` : ""}`;
}
// The only `gh <command> <subcommand>` pairs a failure may name; any other command is reported as `command`.
const COMMAND_OPERATIONS = [
  "issue view",
  "pr view",
  "pr list",
  "pr create",
  "pr edit",
  "pr ready",
];

export function safeApiOperation(
  commandArgs: string[],
  label: string | undefined,
) {
  const operation = `${commandArgs[0]} ${commandArgs[1]}`;
  if (COMMAND_OPERATIONS.includes(operation)) return operation;
  if (commandArgs[0] !== "api") return "command";
  // A call site's constant label, never the endpoint or any runtime input: a 403 alone adds those (`forbiddenDetail`).
  return API_OPERATION_LABELS.includes(label as string)
    ? (label as string)
    : "api request";
}

const MAX_DETAIL_LENGTH = 500;
function scrub(text: string, secrets: readonly string[]) {
  return (
    redact(text, secrets)
      // oxlint-disable-next-line no-control-regex -- Control characters must not reach a report.
      .replace(/[\u0000-\u001f\u007f]+/gu, " ")
      .replace(/;\s/gu, ", ")
      .trim()
  );
}

// The request a 403 refused: `METHOD endpoint` of a `gh api` call, or the subcommand and pull request number of a
// `gh pr` call. Never headers, input or other flags.
function requestLine(commandArgs: string[]) {
  if (commandArgs[0] === "pr") {
    const [, subcommand, number = ""] = commandArgs;
    if (!COMMAND_OPERATIONS.includes(`pr ${subcommand}`)) return undefined;
    return `pr ${subcommand}${/^\d+$/u.test(number) ? ` ${number}` : ""}`;
  }
  return apiRequestLine(commandArgs);
}

function apiRequestLine(commandArgs: string[]) {
  if (commandArgs[0] !== "api") return undefined;
  let method: string | undefined;
  let endpoint: string | undefined;
  for (let index = 1; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (arg === "--method" || arg === "-X") method = commandArgs[(index += 1)];
    else if (arg.startsWith("--method=")) method = arg.slice(9);
    else if (/^--?[A-Za-z]/u.test(arg)) {
      // Flags that take a value (headers, input, fields, jq) never name the endpoint.
      if (
        /^(?:--(?:header|input|field|raw-field|jq|template|cache|hostname)|-[HFfq])$/u.test(
          arg,
        )
      )
        index += 1;
    } else endpoint ??= arg;
  }
  if (!endpoint) return undefined;
  return `${(method ?? "GET").toUpperCase()} ${endpoint}`;
}

/**
 * What a 403 adds to the closed reason so it explains itself: the request line and GitHub's own `message` and
 * `documentation_url`, scrubbed of credentials and bounded as a whole. Empty for any other status.
 */
export function forbiddenDetail(
  error: WriterFailureInput,
  commandArgs: string[],
  secrets: readonly string[],
) {
  if (error?.status !== 403) return "";
  const parts: string[] = [];
  const request = requestLine(commandArgs);
  if (request) parts.push(scrub(request, secrets));
  if (typeof error.githubMessage === "string" && error.githubMessage)
    parts.push(`message: ${scrub(error.githubMessage, secrets)}`);
  if (typeof error.documentationUrl === "string" && error.documentationUrl)
    parts.push(`documentation: ${scrub(error.documentationUrl, secrets)}`);
  return parts.join("; ").slice(0, MAX_DETAIL_LENGTH);
}

/** Whether GitHub refused the credential or the request (401, 403, a credential rejection), not merely failed it. */
export function isRefusedAccess(error: WriterFailureInput) {
  return (
    error?.status === 401 ||
    error?.status === 403 ||
    writerFailureReason(error) === "credential rejection"
  );
}

// Extract only a closed reason category from a GitHub command failure.
export function writerFailureReason(error: WriterFailureInput) {
  const status =
    Number.isInteger(error?.status) &&
    error!.status! >= 100 &&
    error!.status! <= 599
      ? error!.status
      : undefined;
  if (status !== undefined) return `HTTP status ${status}`;
  if (
    /(?:credential|authentication|authorization).{0,30}(?:reject|denied|invalid)|(?:reject|denied|invalid).{0,30}(?:credential|authentication|authorization)/iu.test(
      error?.message ?? "",
    )
  )
    return "credential rejection";
  return undefined;
}
