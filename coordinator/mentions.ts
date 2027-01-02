// Model-written prose posted to GitHub must not mention an account by accident: `@types/node` or `@media` in a
// report would notify whoever owns that name. A zero-width space after the `@` stops GitHub reading a mention, the
// method `plainCommentLine` uses. This is separate from `neutralizeMarkers`, whose callers also feed fences and
// code spans.
//
// An `@` is changed only where GitHub could read a mention (a user or `org/team` name after it, no letter, digit or
// slash before it). Code (`markdown-code.ts` says what is), link destinations, autolinks, bare URLs and reference
// definitions are left as written; so is an email address, whose `@` follows a word character. The result has no `@`
// followed by a name character where one was changed, so applying it again changes nothing.
import { replaceOutsideCode } from "./markdown-code.ts";
import { neutralizeMarkers } from "./markers.ts";

const ZERO_WIDTH_SPACE = "\u200b";

// A token left as written, or an `@` that may be a mention.
const TOKEN = new RegExp(
  [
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

/** Model-written prose with every `@` that could mention an account followed by a zero-width space. */
export function neutralizeMentions(text: string): string {
  if (!text.includes("@")) return text;
  return replaceOutsideCode(text, TOKEN, ([match]) =>
    match === "@" ? `@${ZERO_WIDTH_SPACE}` : match,
  );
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
