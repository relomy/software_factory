// Constant labels a call site may attach to an `api` call so a failure names its operation.
// Only these exact strings are reported; anything else falls back to `api request`.
const API_OPERATION_LABELS = ["explore issue read", "explore reference read"];
// The only `gh <command> <subcommand>` pairs a failure may name; any other command is reported as `command`.
const COMMAND_OPERATIONS = [
  "issue view",
  "pr view",
  "pr list",
  "pr create",
  "pr edit",
  "pr ready",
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
      : /\bHTTP(?: error)?\s+(\d{3})\b/iu.exec(error?.message ?? "")?.[1];
  if (status !== undefined) return `HTTP status ${status}`;
  if (
    /(?:credential|authentication|authorization).{0,30}(?:reject|denied|invalid)|(?:reject|denied|invalid).{0,30}(?:credential|authentication|authorization)/iu.test(
      error?.message ?? ""
    )
  )
    return "credential rejection";
  return undefined;
}
