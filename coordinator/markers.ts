import { replaceOutsideCode } from "./markdown-code.ts";

// Idempotency by hidden marker: the report, the review comment, and the pull request are each found by
// the marker embedded in their body before anything is created.
export function findByMarker<Item extends { body?: string | null } | null>(
  items: readonly Item[] | null | undefined,
  marker: string,
): Item | undefined {
  return (items ?? []).find((item) => item?.body?.includes(marker));
}

// Untrusted text placed in a comment body must not contain a factory marker, or `findByMarker` would find
// that comment for a marker it does not own. Every marker opens with `<!--`, so breaking that opener
// breaks them all. The replacement cannot itself form a new `<!--`, whatever text surrounds it.
/** @param {string} text */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll("<!--", "<\\!--");
}

// A fence one backtick longer than the longest backtick run in the text (and at least three), so the text
// cannot close it early.
export function fenceFor(text: string): string {
  const longest = Math.max(
    0,
    ...(text.match(/`+/gu) ?? []).map((run) => run.length),
  );
  return "`".repeat(Math.max(3, longest + 1));
}

// A code span the text cannot close early: its delimiter is one backtick longer than the longest backtick run in
// the text, padded with a space when the text starts or ends with a backtick. A line break would end the line, so
// control characters and the Unicode line and paragraph separators become spaces.
export function codeSpan(text: string) {
  const flat = text.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
  const longest = Math.max(
    0,
    ...(flat.match(/`+/gu) ?? []).map((run) => run.length),
  );
  const delimiter = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${delimiter}${pad}${flat}${pad}${delimiter}`;
}

export const oneLine = (text: string) => text.replaceAll(/\s*[\r\n]\s*/gu, " ");

// A model's text as one line of a comment: no factory marker, no line break, and no `<details>` or `<summary>` tag that
// could close a folded section early or open another.
export function inertLine(text: string): string {
  return oneLine(neutralizeMarkers(text)).replaceAll(
    /<(\/?)(details|summary)/giu,
    "<\\$1$2",
  );
}

// A `<details>` or `<summary>` tag, also one glued to a word, as in `Box<Details>`, which GitHub opens all the same.
const DISCLOSURE_TAG = /<(?=\/?(?:details|summary)(?:[\s/>]|$))/giu;

// `[label]:` at the start of a line, also in a quote or a list item.
const DEFINITION =
  /^((?:[ \t]*(?:>|[-*+]|\d+[.)]))*[ \t]*)\[(?=(?:\\[\s\S]|[^[\]\\])+\]:)/gmu;

type Escape = [pattern: RegExp, escaped: (match: RegExpExecArray) => string];

const backslashAfter = () => "<\\";

const MARKDOWN_ESCAPES: Escape[] = [
  [/<(?=[?!])/gu, backslashAfter],
  [DISCLOSURE_TAG, backslashAfter],
  [DEFINITION, (match) => `${match[1]}\\[`],
];

// Applied until nothing changes: an escaped tag no longer starts raw HTML or ends a list, which can make prose of what
// was code.
function escapeOutsideCode(text: string, escapes: Escape[]) {
  let out = text;
  let before;
  do {
    before = out;
    for (const [pattern, escaped] of escapes)
      out = replaceOutsideCode(out, pattern, escaped);
  } while (out !== before);
  return out;
}

// A model's Markdown for a pull request review comment that opens with the verdict (#1262), so that none of it hides or
// changes what is around it: no wrapper tag, nothing opened by `<?` or `<!`, and no link reference or footnote
// definition, which GitHub applies to the whole comment. A backslash keeps the text readable. Code is left as written,
// so pass the text as the comment will hold it: a quote, indent or join made afterwards can change what is code.
export function inertModelMarkdown(text: string): string {
  return escapeOutsideCode(text, MARKDOWN_ESCAPES);
}

// The elements an HTML parser does not close when the list item or folded section around them ends.
const ENCLOSING_TAG =
  /<(?=\/?(?:applet|caption|marquee|object|select|table|template)(?:[\s/>]|$))/giu;

// A finding's text in that comment. Sections follow it, so it also opens none of the elements that would keep them
// inside.
export function inertFindingMarkdown(text: string): string {
  return escapeOutsideCode(text, [
    ...MARKDOWN_ESCAPES,
    [ENCLOSING_TAG, backslashAfter],
  ]);
}
