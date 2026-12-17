// Appends each raw line of a model turn's stream-json output to a private `.stream.jsonl` file beside the turn's
// `.raw.log`, as it arrives, so a reader of the diagnostics folder can follow tool calls and their output live.
// Sandcastle swallows what its stream callback throws, so a failed write is reported here, once, and never thrown.
// Private to `coordinator/sandcastle-runner.ts`.
import { errorMessageText } from "../error-output.ts";
import { appendPrivate } from "../private-files.ts";

// Past this many bytes in one file the stream is cut.
export const STREAM_LOG_LIMIT_BYTES = 16 * 1024 * 1024;

const CUT_MARKER = `${JSON.stringify({ type: "stream-cut", reason: "size-cap" })}\n`;

export function streamLogPath(rawLogPath: string) {
  return rawLogPath.replace(/\.raw\.log$/, ".stream.jsonl");
}

export function createAgentStreamLog(rawLogPath: string) {
  const path = streamLogPath(rawLogPath);
  let written = 0;
  let stopped = false;
  return {
    append(line: string) {
      if (stopped) return;
      try {
        const text = `${line.replace(/\n$/u, "")}\n`;
        const size = Buffer.byteLength(text);
        if (written + size > STREAM_LOG_LIMIT_BYTES) {
          stopped = true;
          appendPrivate(path, CUT_MARKER);
          return;
        }
        appendPrivate(path, text);
        written += size;
      } catch (error) {
        stopped = true;
        console.error(
          `Could not write the agent stream diagnostics: ${errorMessageText(error)}`,
        );
      }
    },
  };
}
