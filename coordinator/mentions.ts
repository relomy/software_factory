// Model-written prose posted to GitHub must not mention an account by accident: `@types/node` or `@media` in a
// report would notify whoever owns that name. A zero-width space after the `@` stops GitHub reading a mention, the
// method `plainCommentLine` uses. This is separate from `neutralizeMarkers`, whose callers also feed fences and
// code spans.
//
// An `@` is changed only where GitHub could read a mention (a user or `org/team` name after it, no letter, digit or
// slash before it). Fenced blocks, matched code spans, link destinations, autolinks, bare URLs and reference
// definitions are left as written; so is an email address, whose `@` follows a word character. A backtick with no
// matching run of the same length starts no code span. The result has no `@` followed by a name character where one
// was changed, so applying it again changes nothing.
import { neutralizeMarkers } from "./markers.ts";

const ZERO_WIDTH_SPACE = "\u200b";

// Group 1 is the column a fence's list item starts its content at; the first reading has none.
const FENCE_OPEN = /^[ \t]*()(`{3,}|~{3,})/u;
const LIST_FENCE_OPEN =
  /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})/u;

// A token left as written, or an `@` that may be a mention.
const TOKEN = new RegExp(
  [
    // A backslash escaping a backslash or a backtick, so an escaped backtick opens no code span.
    String.raw`\\[\\\x60]`,
    // A matched code span, never across a blank line or into a line that starts another block (a list item, quote,
    // heading or table row), where GitHub reads each backtick on its own.
    "(?<!`)(`+)(?!`)(?:(?!\\n[ \\t]*(?:\\n|[-*+][ \\t]|\\d{1,9}[.)][ \\t]|#{1,6}(?:[ \\t]|\\n|$)|>|\\|))[\\s\\S])*?(?<!`)\\1(?!`)",
    // An inline link destination (with balanced parentheses), then an autolink.
    String.raw`\]\((?:<[^>\n]*>|(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))*)`,
    String.raw`<[a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*>`,
    // An HTML tag, whose attributes are not prose; a bare URL, which GitHub reads up to whitespace or `<`; and a
    // reference definition.
    String.raw`</?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?)*\s*/?>`,
    String.raw`\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s<]+`,
    String.raw`^[ \t]{0,3}\[[^\]\n]*\]:[ \t]*\S+`,
    // A mention: not after a letter, digit or slash, and before a name character. An underscore before it can be
    // emphasis (`_@bob_`), so it does not rule one out.
    String.raw`(?<![\p{L}\p{N}/])@(?=[A-Za-z0-9])`,
  ].join("|"),
  "gmu",
);

function neutralizeInProse(text: string) {
  return text.replaceAll(TOKEN, (match) =>
    match === "@" ? `@${ZERO_WIDTH_SPACE}` : match,
  );
}

function outsideFences(text: string, fenceOpen: RegExp): string {
  const out: string[] = [];
  let prose: string[] = [];
  let fence: { char: string; length: number; indent: number } | undefined;
  const flush = () => {
    if (prose.length) out.push(neutralizeInProse(prose.join("\n")));
    prose = [];
  };
  for (const line of text.split("\n")) {
    // A line indented less than that has left the item, which ends the fence.
    if (fence && line.trim() && line.search(/\S/u) < fence.indent)
      fence = undefined;
    if (fence) {
      out.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fence.length &&
        trimmed === fence.char.repeat(trimmed.length)
      )
        fence = undefined;
      continue;
    }
    const open = fenceOpen.exec(line);
    const run = open?.[2];
    if (
      run &&
      !(run.startsWith("`") && line.slice(open[0].length).includes("`"))
    ) {
      flush();
      out.push(line);
      const indent = open[1]?.length ?? 0;
      fence = { char: run.charAt(0), length: run.length, indent };
      continue;
    }
    prose.push(line);
  }
  flush();
  return out.join("\n");
}

/** Model-written prose with every `@` that could mention an account followed by a zero-width space. */
export function neutralizeMentions(text: string): string {
  if (!text.includes("@")) return text;
  // Each reading finds prose the other takes for code, so a mention either one finds is made inert.
  return outsideFences(outsideFences(text, FENCE_OPEN), LIST_FENCE_OPEN);
}

/** Model-written prose for a comment body: no factory marker, and no `@` that could mention an account. */
export function inertProse(text: string): string {
  return neutralizeMentions(neutralizeMarkers(text));
}

/** One bullet of model prose: no mention, and the text after its first line indented under the bullet, so a fence the
 * text opens ends with the bullet and does not hide the text that follows the list. */
export function inertItem(text: string): string {
  return `- ${neutralizeMentions(text).replaceAll(/\n(?=[^\n])/gu, "\n  ")}`;
}
