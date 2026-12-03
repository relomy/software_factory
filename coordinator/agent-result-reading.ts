// Reads one agent turn's output into a single result: finds the <factory-result> blocks, parses them and checks the
// shape the phase promised. The runner owns the messages built from a read; this owns the read itself.
import { resultShapeError } from "./result-shape.ts";
import type { ResultValue } from "./result-shape.ts";

const RESULT_OPEN = "<factory-result>";
const RESULT_CLOSE = "</factory-result>";

// The raw text of every block. A block ends at the first closing tag after which its content parses as JSON, so a
// closing tag quoted inside a JSON string does not cut it off; with no such tag it ends at the first one, and the
// parse error is reported from that text.
function findResultBlocks(stdout: string) {
  const blocks: string[] = [];
  let from = 0;
  for (;;) {
    const start = stdout.indexOf(RESULT_OPEN, from);
    if (start === -1) return blocks;
    const contentStart = start + RESULT_OPEN.length;
    let end = stdout.indexOf(RESULT_CLOSE, contentStart);
    if (end === -1) return blocks;
    const first = end;
    while (!parsesAsJson(stdout.slice(contentStart, end))) {
      end = stdout.indexOf(RESULT_CLOSE, end + RESULT_CLOSE.length);
      if (end === -1) {
        end = first;
        break;
      }
    }
    blocks.push(stdout.slice(contentStart, end));
    from = end + RESULT_CLOSE.length;
  }
}

function parsesAsJson(text: string) {
  try {
    JSON.parse(text.trim());
    return true;
  } catch {
    return false;
  }
}

// Reads one turn's output into exactly one kind: `missing` (no <factory-result> block), `invalid` (several blocks, one
// whose content is not valid JSON, or JSON that is the wrong shape for `phase`; `error` is the exact text) or `valid`
// (`output` is the parsed result). `blocks` is the raw text of every block found.
export function readAgentResult(stdout: string, phase: string) {
  const blocks = findResultBlocks(stdout);
  if (blocks.length === 0)
    return {
      kind: "missing",
      error: "Agent output contained no <factory-result> block",
      blocks,
    };
  if (blocks.length > 1)
    return {
      kind: "invalid",
      error: `Agent output contained ${blocks.length} <factory-result> blocks, expected one`,
      blocks,
    };
  let output: ResultValue;
  try {
    output = JSON.parse(blocks[0]!.trim());
  } catch (cause) {
    return {
      kind: "invalid",
      error: (cause as SyntaxError).message,
      blocks,
      cause,
    };
  }
  const error = resultShapeError(phase, output);
  return error
    ? { kind: "invalid", error, blocks }
    : { kind: "valid", output, blocks };
}

// The part of a read that the phase evidence keeps: the parsed output is already in the retained stdout.
export function resultReadEvidence({
  kind,
  error,
  blocks,
}: {
  kind: string;
  error?: string;
  blocks: string[];
}) {
  return { kind, ...(error ? { error } : {}), blocks };
}

// Parser errors can quote arbitrary output, and unsupported result values are model text.
// Keep exact errors in evidence; only bounded validation feedback reaches the repair instruction.
export function invalidResultPrompt(read: { error: string; cause?: unknown }) {
  let feedback = read.error;
  if (read.cause) {
    feedback =
      read.error.match(
        /^Unexpected non-whitespace character after JSON at position [0-9]+/
      )?.[0] ?? "The block content is not valid JSON";
  } else if (feedback.startsWith("Unsupported ")) {
    feedback =
      "Unsupported phase result; use a result value allowed by the phase instructions";
  }
  return String.raw`A <factory-result> block was present but could not be used: ${feedback}. Emit exactly one corrected <factory-result> block, with no other change to the task.
Do not repeat the review or other task work, make new changes, or replace your report with the example. Preserve the report content, findings, verdict, questions, choices and any required prBody. For a review, use summary for the outcome and concerns, and details for the full findings and evidence.
Use JSON string keys for summary and details. Omit XML field tags such as </summary>. Inside the envelope, the complete JSON object must be followed immediately by </factory-result> apart from whitespace; no extra braces, tags or prose belong there.
Construct the entire result object with JSON.stringify or an available equivalent (including multiline prose and required PR fields), validate that exact serialization with JSON.parse or an equivalent, then return it unchanged between the envelope tags. Use the phase instructions for required fields and allowed result values.
Complete valid review envelope example (illustrative content only):
<factory-result>{"result":"reviewed","summary":"**Code changed:** 1 fix\n- The warning now clears when polling stops.","details":"Spec\n- The warning clears when polling stops: tested by “stopping polling clears the warning”, which failed without the fix. Fixed at src/polling.ts:57 by resetting the warning.\n\nCorrectness\n- None. Checked repeated stops and timer cleanup.\n\nStandards\n- None. Checked naming and the repository’s test rules.\n\nSimplification\n- None. Checked whether warning resets could share a single path.\n\nChecks: npm test passed.","prBody":"## Summary\nClear the warning on stop.\n\n## Evidence\nThe regression test failed before the fix and passed afterward.\n\n## Merge Danger\nThe change is limited to polling shutdown."}</factory-result>`;
}
