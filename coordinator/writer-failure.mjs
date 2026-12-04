import { githubRequestId } from "./github-request-id.ts";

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
];
export function isMissingActivityLabel(error, operation, label) {
  return (
    writerFailureReason(error) === "HTTP status 404" &&
    ACTIVITY_LABEL_OPERATIONS.includes(operation) &&
    ["agent:in-progress", "agent:needs-attention"].includes(label)
  );
}
export function missingActivityLabelError() {
  // oxlint-disable-next-line eslint/preserve-caught-error -- The safe 404 metadata is preserved without raw transport fields or a cause.
  return Object.assign(new Error("GitHub returned HTTP status 404"), {
    status: 404,
  });
}
export function safeWriterFailureReason(error, operation) {
  const exit =
    Number.isInteger(error?.exitCode) &&
    error.exitCode >= 0 &&
    error.exitCode <= 255
      ? error.exitCode
      : "unknown";
  const category =
    {
      __proto__: null,
      ENOENT: "unavailable",
      EACCES: "unavailable",
      ETIMEDOUT: "timeout",
      ABORT_ERR: "aborted",
      MISSING_LOGIN: "missing-login",
    }[error?.code] ?? (exit !== "unknown" ? "process-exit" : "command-failure");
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
  // The token-file source's login lookup and the forwarded owner check. The GitHub App source never calls it: its
  // login is established when the token is minted, and an installation token cannot read `GET /user`.
  "api user",
];

export function safeApiOperation(commandArgs, label) {
  const operation = `${commandArgs[0]} ${commandArgs[1]}`;
  if (COMMAND_OPERATIONS.includes(operation)) return operation;
  if (commandArgs[0] !== "api") return "command";
  // A call site's constant label, never the endpoint or any runtime input.
  return API_OPERATION_LABELS.includes(label) ? label : "api request";
}

// Extract only a closed reason category from a GitHub command failure.
export function writerFailureReason(error) {
  const status =
    Number.isInteger(error?.status) &&
    error.status >= 100 &&
    error.status <= 599
      ? error.status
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
