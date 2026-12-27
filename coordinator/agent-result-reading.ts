// Reads one agent turn's output into a single result: finds the result the model gave, parses it and checks the shape
// the phase promised. The runner owns the messages built from a read; this owns the read itself. A turn whose provider
// was given the phase's result schema (`result-schema.ts`) ends in one JSON object, `{"report": {...}}`; any other turn
// is read for its <factory-result> blocks, the way every turn was before the schema was passed.
import { RESULT_ENVELOPE_KEY, unwrapReport } from "./result-schema.ts";
import { resultShapeError } from "./result-shape.ts";
import type { ResultValue } from "./result-shape.ts";
import { isPrReviewTurn, prReviewShapeError } from "./pr-review-result.ts";

const RESULT_OPEN = "<factory-result>";
const RESULT_CLOSE = "</factory-result>";
// How a broken result begins: a JSON object or array, or a fenced one. Prose after a named tag begins otherwise.
const ATTEMPT = /^\s*(?:\{\s*["}]|\[\s*[{"\]]|```json)/u;

// The raw text of every block. A block ends at the first closing tag after which its content parses as JSON, so a
// closing tag quoted inside a JSON string does not cut it off; with no such tag it ends at the first one, and the parse
// error is reported from that text. An opening tag with no such tag that does not begin an attempt at a result is one
// the prose only names (#1308): it is passed over, and is the block only when the output holds no other, so that its
// error is still reported.
function findResultBlocks(stdout: string) {
  const blocks: string[] = [];
  let named: string | undefined;
  let from = 0;
  for (;;) {
    const start = stdout.indexOf(RESULT_OPEN, from);
    if (start === -1) break;
    const contentStart = start + RESULT_OPEN.length;
    let end = stdout.indexOf(RESULT_CLOSE, contentStart);
    if (end === -1) break;
    const first = end;
    while (!parsesAsJson(stdout.slice(contentStart, end))) {
      end = stdout.indexOf(RESULT_CLOSE, end + RESULT_CLOSE.length);
      if (end === -1) {
        end = first;
        break;
      }
    }
    const block = stdout.slice(contentStart, end);
    if (!parsesAsJson(block) && !ATTEMPT.test(block)) {
      named = block;
      from = contentStart;
      continue;
    }
    blocks.push(block);
    from = end + RESULT_CLOSE.length;
  }
  if (blocks.length === 0 && named !== undefined) blocks.push(named);
  return blocks;
}

function parsesAsJson(text: string) {
  try {
    JSON.parse(text.trim());
    return true;
  } catch {
    return false;
  }
}

// The final JSON object of an enforced turn, with its raw text, or undefined when the output ends in no object with a
// `report` member. Codex's output is its earlier messages' prose followed directly by that object, so the object starts
// at the last `{` from which the rest of the output parses: a `{` inside the object's own strings leaves a rest that
// does not parse, and a `{` in the prose before it is never reached.
function findEnforcedObject(stdout: string) {
  const text = stdout.trimEnd();
  if (!text.endsWith("}")) return undefined;
  for (
    let start = text.lastIndexOf("{");
    start !== -1;
    start = start === 0 ? -1 : text.lastIndexOf("{", start - 1)
  ) {
    const raw = text.slice(start);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      continue;
    }
    return value && typeof value === "object" && RESULT_ENVELOPE_KEY in value
      ? { raw, value }
      : undefined;
  }
  return undefined;
}

// The shape error of a result: a pull request review's list and fix replies have their own shapes, any other phase's is
// `resultShapeError`.
function shapeErrorOf(
  phase: string,
  value: ResultValue,
  shape: { architectureReview?: boolean },
) {
  return isPrReviewTurn(phase)
    ? prReviewShapeError(phase, value)
    : resultShapeError(phase, value, shape);
}

// Reads one turn's output into exactly one kind: `missing` (no <factory-result> block), `invalid` (several blocks, one
// whose content is not valid JSON, or JSON that is the wrong shape for `phase`; `error` is the exact text) or `valid`
// (`output` is the parsed result). `blocks` is the raw text of every block found. `shape` is what `resultShapeError`
// needs to know of the run beyond its phase.
export function readAgentResult(
  stdout: string,
  phase: string,
  shape: { architectureReview?: boolean } = {},
) {
  const enforced = findEnforcedObject(stdout);
  if (enforced) {
    const source = "envelope";
    const blocks = [enforced.raw];
    const unwrapped = unwrapReport(enforced.value);
    if ("error" in unwrapped)
      return { kind: "invalid", error: unwrapped.error, blocks, source };
    const error = shapeErrorOf(phase, unwrapped.result, shape);
    return error
      ? { kind: "invalid", error, blocks, source }
      : { kind: "valid", output: unwrapped.result, blocks, source };
  }
  const blocks = findResultBlocks(stdout);
  if (blocks.length === 0)
    return {
      kind: "missing",
      error: "Agent output contained no <factory-result> block",
      blocks,
      source: "none",
    };
  if (blocks.length > 1)
    return {
      kind: "invalid",
      error: `Agent output contained ${blocks.length} <factory-result> blocks, expected one`,
      blocks,
      source: "block",
    };
  let output: ResultValue;
  try {
    // The members a result gives as null (the prompt's shapes do) are absent, as `unwrapReport` reads an enforced turn.
    const parsed: unknown = JSON.parse(blocks[0]!.trim());
    output = (
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.fromEntries(
            Object.entries(parsed).filter(([, member]) => member !== null),
          )
        : parsed
    ) as ResultValue;
  } catch (cause) {
    return {
      kind: "invalid",
      error: (cause as SyntaxError).message,
      blocks,
      source: "block",
      cause,
    };
  }
  const error = shapeErrorOf(phase, output, shape);
  return error
    ? { kind: "invalid", error, blocks, source: "block" }
    : { kind: "valid", output, blocks, source: "block" };
}

// The part of a read that the phase evidence keeps: the parsed output is already in the retained stdout. `source` says
// whether the result came from the enforced `report` object (`envelope`), a `<factory-result>` block (`block`) or
// neither (`none`), so the soak that decides whether the block reader can go (#882) can count each.
export function resultReadEvidence({
  kind,
  error,
  blocks,
  source,
}: {
  kind: string;
  error?: string;
  blocks: string[];
  source?: string;
}) {
  return {
    kind,
    ...(error ? { error } : {}),
    blocks,
    ...(source ? { source } : {}),
  };
}

// Parser errors can quote arbitrary output, and unsupported result values are model text.
// Keep exact errors in evidence; only bounded validation feedback reaches the repair instruction.
export function invalidResultPrompt(read: { error: string; cause?: unknown }) {
  let feedback = boundedFeedback(read);
  if (!read.cause && feedback.startsWith("Unsupported "))
    feedback =
      "Unsupported phase result; use a result value allowed by the phase instructions";
  return String.raw`Your result could not be used: ${feedback}. Give exactly one corrected result as your final output, in its "report" member, with no other change to the task.
Do not repeat the review or other task work, make new changes, or replace your report with the example. Preserve the report content, findings, verdict, questions, choices and any required pr* fields. For a review, use summary for the outcome and concerns, and details for the full findings and evidence.
Complete valid review output (illustrative content only):
{"report":{"result":"reviewed","summary":"**Code changed:** 1 fix\n- The warning now clears when polling stops.","details":"Spec\n- The warning clears when polling stops: tested by “stopping polling clears the warning”, which failed without the fix. Fixed at src/polling.ts:57 by resetting the warning.\n\nCorrectness\n- None. Checked repeated stops and timer cleanup.\n\nStandards\n- None. Checked naming and the repository’s test rules.\n\nSimplification\n- None. Checked whether warning resets could share a single path.\n\nChecks: npm test passed.","prSummary":"Clear the warning on stop.\n\n${"```"}text\non(stop)\n  clear warning\n${"```"}","prEvidence":"The regression test failed before the fix and passed afterward.","prMergeDanger":"The change is limited to polling shutdown."}}`;
}

// The same feedback for a review's list of findings, a `<factory-result>` block (ADR 0019, 0021).
export function invalidBlockPrompt(
  read: { error: string; cause?: unknown },
  what: string,
) {
  const feedback = boundedFeedback(read);
  return `Your ${what} could not be used: ${feedback}. Give it again as exactly one <factory-result> block holding JSON, in the form you were asked for, and nothing after it. Do not run commands, change anything, or add to what you already reported.`;
}

function boundedFeedback(read: { error: string; cause?: unknown }) {
  if (read.cause)
    return (
      read.error.match(
        /^Unexpected non-whitespace character after JSON at position [0-9]+/,
      )?.[0] ?? "The block content is not valid JSON"
    );
  return read.error;
}
