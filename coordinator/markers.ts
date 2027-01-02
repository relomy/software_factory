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

// No `<details>` or `<summary>` tag, so the text cannot close a folded section early or open another. A backslash after
// the `<` leaves the text readable, also inside a code span or fence.
export function inertDisclosureTags(text: string): string {
  return text.replaceAll(/<(\/?)(details|summary)/giu, "<\\$1$2");
}

// A model's text as one line of a comment: no factory marker, no line break and no disclosure tag.
export function inertLine(text: string): string {
  return inertDisclosureTags(
    neutralizeMarkers(text).replaceAll(/\s*[\r\n]\s*/gu, " "),
  );
}
