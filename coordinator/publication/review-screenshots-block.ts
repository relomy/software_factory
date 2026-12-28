// The Review screenshots block: the part of a pull request body that the coordinator owns, between two markers, showing
// the latest review's screenshots. One pure function from the body and the run's published screenshots to the new body;
// it does no I/O and never throws. Private to `coordinator/publication.ts`, which re-exports it.
import { isBeforeNote } from "../before-reasons.ts";
import { neutralizeMarkers } from "../markers.ts";
import { neutralizeMentions } from "../mentions.ts";

const START = "<!-- software-factory:review-screenshots -->";
const END = "<!-- /software-factory:review-screenshots -->";
const RUN_MARKER = /^<!--[ \t]*software-factory-run:/iu;
const EVIDENCE_HEADING = /^##[ \t]+Evidence[ \t]*#*[ \t]*$/iu;
const HEADING = /^#{1,6}(?:[ \t]|$)/u;
const PLACEHOLDER =
  /^`?Screenshots: pending review \(implementation has no browser\)\.?`?$/u;
const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const MAX_REASON = 300;

type Evidence =
  | { rung: "fixture-route" | "isolated-render"; reason?: undefined }
  | { rung: "stated-gap"; reason?: string };

export interface ReviewScreenshots {
  runId: string;
  // The code commit the screenshots were taken at.
  codeCommit: string;
  // The head the body describes.
  head: string;
  evidence: Evidence;
  // Empty for a review that published nothing: the existing block keeps its images and its caption is updated.
  images: { name: string; url: string }[];
  // The block an earlier review wrote (`existingReviewScreenshotsBlock`), for a body that was rebuilt without it: a
  // review that published nothing puts it back, with its caption updated.
  previousBlock?: string;
  // Why no "before" screenshots were taken, when the diff base could not be served: one line in the caption.
  beforeNote?: string;
}

interface Line {
  text: string;
  start: number;
  end: number;
  fenced: boolean;
}

// The lines of `body` with their offsets, and whether each lies in a code fence (the fence lines included).
function linesOf(body: string) {
  const lines: Line[] = [];
  let fence: { char: string; length: number } | undefined;
  let start = 0;
  while (start <= body.length) {
    const newline = body.indexOf("\n", start);
    const next = newline < 0 ? body.length : newline;
    const end = body[next - 1] === "\r" && newline >= 0 ? next - 1 : next;
    const text = body.slice(start, end);
    let fenced = fence !== undefined;
    const opening = OPENING_FENCE.exec(text)?.[1];
    if (fence === undefined) {
      if (opening) {
        fence = { char: opening[0]!, length: opening.length };
        fenced = true;
      }
    } else if (
      opening?.[0] === fence.char &&
      opening.length >= fence.length &&
      text.trim() === opening
    ) {
      fence = undefined;
    }
    if (start < body.length || text !== "")
      lines.push({ text, start, end, fenced });
    if (newline < 0) break;
    start = newline + 1;
  }
  return lines;
}

const short = (commit: string) => commit.slice(0, 7);

function singleLine(text: string) {
  const clean = neutralizeMarkers(text.replaceAll(/\s+/gu, " ").trim());
  return neutralizeMentions(
    clean.length > MAX_REASON ? `${clean.slice(0, MAX_REASON)}…` : clean,
  );
}

function rungLine({ rung, reason }: Evidence) {
  if (rung === "isolated-render")
    return "These are an isolated render of the changed component on a dev harness route, not its real route.";
  if (rung !== "stated-gap") return undefined;
  const why = reason ? singleLine(reason) : "";
  return `Gap: the changed state is not shown on screen${why ? `: ${why}` : "."}`;
}

function captionOf(shots: ReviewScreenshots) {
  const lines = [
    `Screenshots taken at \`${short(shots.codeCommit)}\` by run \`${shots.runId}\`.`,
  ];
  const rung = rungLine(shots.evidence);
  if (rung) lines.push(rung);
  // Only the fixed reasons: the base's own output never reaches the pull request.
  if (shots.beforeNote && isBeforeNote(shots.beforeNote))
    lines.push(`Before: not shown, ${shots.beforeNote}`);
  if (shots.head !== shots.codeCommit)
    lines.push(
      `The head is now \`${short(shots.head)}\`; these screenshots predate it.`,
    );
  return lines;
}

const BEFORE = /^before--/u;
const VISIBLE_ROWS = 3;
// The width is the last token of the key, so a state name that contains 390 is not a phone row.
const PHONE = /(?:^|[-_.])390$/u;

// What names a state and width, whatever the prefix and however many hyphens separate them: `before--ready--390.png`
// and `after--ready-390.png` both give `ready-390`.
const keyOf = (name: string) =>
  name
    .replace(/^(?:before|after)--/u, "")
    .replace(/\.png$/iu, "")
    .replaceAll(/-+/gu, "-");

// One row per "after" image, with the "before" image of the same state and width beside it. A "before" with no "after"
// gets a row of its own. Phone-width rows come first; otherwise the order is kept. Rows past the first few are folded.
function tableOf(images: ReviewScreenshots["images"]) {
  const afters = images.filter(({ name }) => !BEFORE.test(name));
  const befores = images.filter(({ name }) => BEFORE.test(name));
  const paired = new Set<string>();
  type Image = ReviewScreenshots["images"][number];
  type Row = { label: string; before?: Image; after?: Image };
  const rows: Row[] = afters.map((after) => {
    const before = befores.find(
      ({ name }) => !paired.has(name) && keyOf(name) === keyOf(after.name),
    );
    if (before) paired.add(before.name);
    return { label: after.name, before, after };
  });
  for (const before of befores)
    if (!paired.has(before.name)) rows.push({ label: before.name, before });
  const phone = (row: Row) => PHONE.test(keyOf(row.label));
  const ordered = [...rows.filter(phone), ...rows.filter((r) => !phone(r))];
  const withBefore = befores.length > 0;
  const table = (part: Row[]) =>
    withBefore
      ? [
          "| Screenshot | Before | After |",
          "| --- | --- | --- |",
          ...part.map(
            ({ label, before, after }) =>
              `| \`${label}\` | ${cell(before)} | ${cell(after)} |`,
          ),
        ]
      : [
          "| Screenshot | After |",
          "| --- | --- |",
          ...part.map(
            ({ label, after }) => `| \`${label}\` | ${cell(after)} |`,
          ),
        ];
  if (ordered.length <= VISIBLE_ROWS) return table(ordered);
  const folded = ordered.slice(VISIBLE_ROWS);
  const hidden = folded.reduce(
    (sum, { before, after }) => sum + (before ? 1 : 0) + (after ? 1 : 0),
    0,
  );
  return [
    ...table(ordered.slice(0, VISIBLE_ROWS)),
    "",
    "<details>",
    `<summary>${hidden} more screenshot${hidden === 1 ? "" : "s"}</summary>`,
    "",
    ...table(folded),
    "",
    "</details>",
  ];
}

const cell = (image: { name: string; url: string } | undefined) =>
  image ? `![${image.name}](${image.url})` : " ";

const staleNoticeLine =
  /^(?:The head is now|This review published no new screenshots)/u;

// The existing block with its caption updated for a head that moved, its images kept.
function updatedBlock(existing: string[], head: string) {
  const split = existing.findIndex((line) => line.trim() === "");
  const caption = existing
    .slice(1, split < 0 ? existing.length : split)
    .filter((line) => !staleNoticeLine.test(line));
  const rest = split < 0 ? [] : existing.slice(split);
  const taken = /taken at `([0-9a-f]+)`/u.exec(caption[0] ?? "")?.[1];
  const moved = taken === undefined || !head.startsWith(taken);
  return [
    START,
    ...caption,
    ...(moved
      ? [
          `This review published no new screenshots; the head is now \`${short(head)}\`.`,
        ]
      : []),
    ...rest,
  ];
}

/**
 * Writes the run's screenshots into the body's Review screenshots block and returns the new body. Text outside the
 * block is unchanged byte for byte. The block goes where the first rule that applies puts it: in place of the first
 * complete block; in place of the factory's "pending review" line; at the end of `## Evidence`; in a new `## Evidence`
 * just above the footer. Markers, headings and the placeholder inside a code fence are ignored.
 */
export function withReviewScreenshotsBlock(
  body: string,
  shots: ReviewScreenshots,
): string {
  try {
    return placeBlock(body, shots);
  } catch {
    return body;
  }
}

// The line range of the first complete block: its first end marker, paired with the nearest start marker before it, so a
// start marker with no end of its own stays text.
function blockSpan(lines: Line[]) {
  const isMarker = (line: Line, text: string) =>
    !line.fenced && line.text.trim() === text;
  const endAt = lines.findIndex(
    (line, index) =>
      isMarker(line, END) &&
      lines.slice(0, index).some((from) => isMarker(from, START)),
  );
  if (endAt < 0) return undefined;
  const startAt = lines.findLastIndex(
    (line, index) => index < endAt && isMarker(line, START),
  );
  return { startAt, endAt };
}

/** The first complete Review screenshots block of `body`, or undefined when it has none. */
export function existingReviewScreenshotsBlock(body: string) {
  const lines = linesOf(body);
  const span = blockSpan(lines);
  return span
    ? lines
        .slice(span.startAt, span.endAt + 1)
        .map((line) => line.text)
        .join("\n")
    : undefined;
}

/** `body` without its first complete Review screenshots block: the block's lines are removed, whatever surrounds them stays. */
export function withoutReviewScreenshotsBlock(body: string) {
  const lines = linesOf(body);
  const span = blockSpan(lines);
  if (!span) return body;
  const first = lines.at(span.startAt);
  const last = lines.at(span.endAt);
  if (!first || !last) return body;
  return (
    body.slice(0, first.start) + body.slice(last.end).replace(/^\r?\n/u, "")
  );
}

function placeBlock(body: string, shots: ReviewScreenshots) {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = linesOf(body);
  const span = blockSpan(lines);
  const join = (block: string[]) => block.join(eol);
  const freshBlock = () => {
    if (shots.images.length > 0)
      return [START, ...captionOf(shots), "", ...tableOf(shots.images), END];
    return shots.previousBlock
      ? updatedBlock(shots.previousBlock.split("\n"), shots.head)
      : [];
  };

  if (span) {
    const { startAt, endAt } = span;
    const existing = lines.slice(startAt, endAt + 1).map((line) => line.text);
    const block =
      shots.images.length === 0
        ? updatedBlock(existing, shots.head)
        : freshBlock();
    return (
      body.slice(0, lines[startAt]!.start) +
      join(block) +
      body.slice(lines[endAt]!.end)
    );
  }
  const fresh = freshBlock();
  if (fresh.length === 0) return body;
  const block = join(fresh);

  const placeholderAt = lines.findIndex(
    (line) => !line.fenced && PLACEHOLDER.test(line.text.trim()),
  );
  if (placeholderAt >= 0) {
    const line = lines[placeholderAt]!;
    return body.slice(0, line.start) + block + body.slice(line.end);
  }

  const footerAt = lines.findIndex(
    (line) => !line.fenced && RUN_MARKER.test(line.text),
  );
  // An `## Evidence` below the footer is not the body's: the block stays above the Run marker.
  const evidenceAt = lines.findIndex(
    (line, index) =>
      !line.fenced &&
      EVIDENCE_HEADING.test(line.text) &&
      (footerAt < 0 || index < footerAt),
  );
  if (evidenceAt >= 0) {
    let last = evidenceAt;
    for (let index = evidenceAt + 1; index < lines.length; index++) {
      const line = lines[index]!;
      if (index === footerAt || (!line.fenced && HEADING.test(line.text)))
        break;
      if (line.text.trim() !== "") last = index;
    }
    const at = lines[last]!.end;
    return `${body.slice(0, at)}${eol}${eol}${block}${body.slice(at)}`;
  }

  const section = `## Evidence${eol}${eol}${block}${eol}${eol}`;
  if (footerAt >= 0) {
    const at = lines[footerAt]!.start;
    const before = body.slice(0, at);
    return `${before}${gapBefore(before, eol)}${section}${body.slice(at)}`;
  }
  return `${body}${gapBefore(body, eol)}${section.trimEnd()}${eol}`;
}

// What separates `text` from a section that follows it: a blank line, however much of one `text` already ends with.
function gapBefore(text: string, eol: string) {
  if (text === "" || text.endsWith(`${eol}${eol}`)) return "";
  return text.endsWith(eol) ? eol : `${eol}${eol}`;
}
