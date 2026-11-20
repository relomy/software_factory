// Bounded capture of a failed model invocation's output. Sandcastle puts only stderr in the thrown error, and a
// non-blank stderr hides the JSON event stream where Codex reports why a turn failed. The stream arrives through
// `logging.onAgentStreamEvent`; this keeps a bounded tail of it per turn, so a continuation failure is never
// blamed on first-turn output, and appends that tail to the failure's message.
import { errorExcerpt, errorMessageText } from "./error-output.mjs";

const EXCERPT_HEADING = "\nModel output excerpt:\n";

// The message of an `error` or `turn.failed` event, read the way Sandcastle's own parser reads it, else the line.
function eventErrorText(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed?.type !== "error" && parsed?.type !== "turn.failed") return null;
  const message =
    (typeof parsed.error === "string" && parsed.error) ||
    parsed.error?.message ||
    parsed.error?.data?.message ||
    parsed.message;
  return typeof message === "string" && message ? message : line;
}

export function createModelFailureCapture() {
  let turn = { stream: "", errors: "" };
  return {
    // Each model turn (the first and the continuation) starts with empty buffers.
    beginTurn() {
      turn = { stream: "", errors: "" };
    },
    onAgentStreamEvent(event) {
      if (event?.type !== "raw" || typeof event.line !== "string") return;
      const line = event.line.replace(/\n$/u, "");
      turn.stream = errorExcerpt(`${turn.stream}${line}\n`);
      const errorText = eventErrorText(line);
      if (errorText !== null)
        turn.errors = errorExcerpt(`${turn.errors}${errorText}\n`);
    },
    // The error events if the stream had any, else the tail of the stream (a banner line is only part of it).
    output() {
      return turn.errors || turn.stream;
    },
  };
}

function alreadyIn(message, output) {
  return output
    .split("\n")
    .filter(Boolean)
    .every((line) => message.includes(line));
}

// Keeps the failure's stderr text and the captured stream output as a private diagnostic, and appends the stream
// output to the error's own message (bounded, keeping the end). The error object stays the same object, so its
// class and properties, and so how the engine classifies it, are untouched. Nothing here may throw: it runs
// while the original failure is propagating.
export async function retainModelFailure(error, capture, writeDiagnostic) {
  const stderr = errorMessageText(error);
  const output = capture.output();
  if (!stderr && !output) return;
  const message =
    output && !alreadyIn(stderr, output)
      ? errorExcerpt(`${stderr}${EXCERPT_HEADING}${output}`)
      : errorExcerpt(stderr);
  try {
    if (error instanceof Error && message !== error.message)
      error.message = message;
  } catch {
    // A message that cannot be rewritten stays as it was.
  }
  try {
    await writeDiagnostic(
      ["stderr:", errorExcerpt(stderr), "", "stdout stream:", output].join("\n")
    );
  } catch {
    // The original failure is what the caller reports.
  }
}
