import { githubRequestId } from "./github-request-id.ts";

/** The operation labels of a request's conversation lock (`request-lock.ts`), as `gh/conversation-lock.ts` attaches them. */
export const CONVERSATION_LOCK_OPERATIONS = {
  read: "read conversation lock",
  lock: "lock conversation",
} as const;
const ACTIVITY_LABEL_OPERATIONS = [
  "activity label existence read",
  "activity label add",
  "activity label remove",
];
// Constant labels a call site may attach to an `api` call so a failure names its operation.
// Only these exact strings are reported; anything else falls back to `api request`.
const API_OPERATION_LABELS = [
  "explore issue read",
  "explore reference read",
  ...ACTIVITY_LABEL_OPERATIONS,
  // The forwarded-request receiver's calls (`scripts/forwarded-request.ts`).
  "read issue",
  "read pull request",
  "read label events",
  "delete label",
  // A request's conversation lock (`request-lock.ts`).
  ...Object.values(CONVERSATION_LOCK_OPERATIONS),
];
// GitHub refusing the lock itself: no permission, a gone or archived conversation, or a conversation it cannot lock.
// The credential still works, so the run goes on; any other status (401, 5xx, a transport failure) still stops it.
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
}
export type WriterFailureInput = WriterFailure | null | undefined;

export function isMissingActivityLabel(
  error: WriterFailureInput,
  operation: string,
  label: string | undefined
) {
  return (
    writerFailureReason(error) === "HTTP status 404" &&
    ACTIVITY_LABEL_OPERATIONS.includes(operation) &&
    ["agent:in-progress", "agent:needs-attention"].includes(label as string)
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
  operation: string
) {
  return (
    (Object.values(CONVERSATION_LOCK_OPERATIONS) as string[]).includes(
      operation
    ) && REFUSED_LOCK_STATUSES.includes(error?.status as number)
  );
}
export function isRefusedReferenceRead(
  error: WriterFailureInput,
  operation: string
) {
  return (
    operation === "explore reference read" &&
    REFUSED_REFERENCE_STATUSES.includes(error?.status as number)
  );
}
export function refusedConversationLockError(error: WriterFailureInput) {
  // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe status crosses, never the raw error.
  return Object.assign(
    new Error(`GitHub returned HTTP status ${error?.status}`),
    { status: error?.status }
  );
}
export function safeWriterFailureReason(
  error: WriterFailureInput,
  operation: string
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
  label: string | undefined
) {
  const operation = `${commandArgs[0]} ${commandArgs[1]}`;
  if (COMMAND_OPERATIONS.includes(operation)) return operation;
  if (commandArgs[0] !== "api") return "command";
  // A call site's constant label, never the endpoint or any runtime input.
  return API_OPERATION_LABELS.includes(label as string)
    ? (label as string)
    : "api request";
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
      error?.message ?? ""
    )
  )
    return "credential rejection";
  return undefined;
}
