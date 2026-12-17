// The run record's block in a comment and the regex that reads it back. Private to `coordinator/run-comment.ts`.
import { RUN_RECORD_MARKER_PREFIX, RUN_RECORD_SCHEMA } from "../run-record.ts";
import type { RunRecord } from "../run-record.ts";

/** The marker line of a record: it names the run, so a retry's report carries its own and earlier ones stay unchanged. */
export function runRecordMarker(record: RunRecord) {
  return `<!-- ${RUN_RECORD_MARKER_PREFIX}${record.runId ?? record.taskId ?? "unknown"} -->`;
}

/** The block a comment carries: the marker, a heading and the record as fenced JSON. */
export function renderRunRecordBlock(record: RunRecord) {
  return [
    runRecordMarker(record),
    "### Run record",
    "",
    "```json",
    JSON.stringify(record, null, 2),
    "```",
  ].join("\n");
}

// The record closes its comment, alone or inside the last collapsed section, so only a block that ends the body counts: text above it, whatever it says, is not one.
const BLOCK = new RegExp(
  `^<!-- ${RUN_RECORD_MARKER_PREFIX}[A-Za-z0-9._-]+ -->\\n### Run record\\n\\n\`\`\`json\\n([^\`]*)\\n\`\`\`(?:\\n\\n</details>)?\\n?$`,
  "u",
);

/** The record that ends a body, in the exact shape `renderRunRecordBlock` writes, or none. */
export function parseRunRecordBlock(body: string): RunRecord | undefined {
  const start = body.lastIndexOf(`<!-- ${RUN_RECORD_MARKER_PREFIX}`);
  const match = start === -1 ? null : BLOCK.exec(body.slice(start));
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[1]!) as RunRecord;
    return parsed.schema === RUN_RECORD_SCHEMA ? parsed : undefined;
  } catch {
    return undefined;
  }
}
