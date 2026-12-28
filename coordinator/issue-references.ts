// The issue-reference rule for a pull request body (see issue #235): every `#N` reference uses a closing keyword
// (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of/Blocked by). Each marker takes one
// reference, except the documented `Blocked by: #1, #2` line, which takes a comma-separated list.
//
// Shared by `scripts/pr-issue-references.ts` (the CI step and the draft check) and the coordinator's publication,
// which repairs a body before it is published. The CI script runs this file with plain Node, before any install, so it
// has no imports and uses erasable TypeScript syntax only.
//
// Known limitation: only `#N` references are checked. The `GH-N` form is not.

// How far back from a reference to look for its keyword or marker.
const MARKER_WINDOW = 40;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]/;

const blank = (text: string) => text.replace(/[^\n]/g, " ");

function indentWidth(line: string) {
  let width = 0;
  for (const character of line) {
    if (character === " ") width += 1;
    else if (character === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

// Indented code needs a blank line (or the body start) before it, and does not
// apply inside a list, where indentation means nesting.
function maskIndentedCode(text: string) {
  let previousBlank = true;
  let inList = false;
  let inCode = false;
  return text
    .split("\n")
    .map((line) => {
      if (!line.trim()) {
        previousBlank = true;
        return line;
      }
      const wasBlank = previousBlank;
      previousBlank = false;
      if (indentWidth(line) < 4) {
        inList = LIST_ITEM.test(line) || (inList && !wasBlank);
        inCode = false;
        return line;
      }
      if (inList || !(wasBlank || inCode)) return line;
      inCode = true;
      return blank(line);
    })
    .join("\n");
}

// `keepLength` leaves CRLF alone, so an index into the masked text is an index into `body`.
function maskCode(body: string, keepLength = false) {
  const withoutBlocks = body.replace(
    /```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)|<!--[\s\S]*?(?:-->|$)/g,
    blank,
  );
  return maskIndentedCode(
    keepLength ? withoutBlocks : withoutBlocks.replace(/\r\n?/g, "\n"),
  ).replace(/`+[^`\n]*`+/g, blank);
}

const CLOSING_KEYWORD = String.raw`fix(?:es|ed)?|close[sd]?|resolve[sd]?`;
const NON_CLOSING_MARKER = String.raw`refs|part\s+of|blocked\s+by`;
const MARKER = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:${CLOSING_KEYWORD}|${NON_CLOSING_MARKER})[*_]*:?[*_]*\s*$`,
  "i",
);
// The documented `Blocked by: #1, #2` line: a reference later in its
// comma-separated list counts as marked. Other markers take one reference each,
// since GitHub closes only the first issue of `Fixes #1, #2`.
const BLOCKED_BY_LIST =
  /(?<![A-Za-z0-9])blocked[ \t]+by[*_]*:?[*_]*[ \t]*(?:#\d+[ \t]*,[ \t]*)+$/i;

function scanReferences(text: string) {
  const references: { number: number; index: number; marked: boolean }[] = [];
  const pattern = /(?<![\w/])#(\d+)\b/g;
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(
      Math.max(0, match.index - MARKER_WINDOW),
      match.index,
    );
    const line = text.slice(
      text.lastIndexOf("\n", match.index) + 1,
      match.index,
    );
    references.push({
      number: Number(match[1]),
      index: match.index,
      marked: MARKER.test(prefix) || BLOCKED_BY_LIST.test(line),
    });
  }
  return references;
}

// The first reference a closing keyword takes in the same repository as `repository`, or undefined: `Fixes #N`,
// `Fixes owner/name#N` or `Fixes https://github.com/owner/name/issues/N`, the forms GitHub closes on. A reference to
// another repository is skipped, and so is a pull request URL or a reference in code or a comment.
// Own pattern, not `scanReferences`: that finds only a bare `#N` and cannot tell a closing keyword or name a repository.
export function firstClosingReference(body: string, repository: string) {
  const name = String.raw`[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+`;
  const pattern = new RegExp(
    String.raw`(?<![A-Za-z0-9])(?:${CLOSING_KEYWORD})[*_]*:?[*_]*[ \t]+(?:https://github\.com/(${name})/issues/|(${name})?#)(\d+)\b`,
    "gi",
  );
  for (const match of maskCode(body).matchAll(pattern)) {
    const named = match[1] ?? match[2];
    if (named === undefined || named.toLowerCase() === repository.toLowerCase())
      return Number(match[3]);
  }
  return undefined;
}

export function parseIssueReferences(body: string) {
  return scanReferences(maskCode(body)).map(({ number, marked }) => ({
    number,
    marked,
  }));
}

export async function checkIssueReferences(
  body: string,
  isPullRequest: (number: number) => Promise<boolean>,
) {
  const lookups = new Map<number, Promise<boolean>>();
  const lookUp = (number: number) => {
    const lookup = lookups.get(number) ?? isPullRequest(number);
    lookups.set(number, lookup);
    return lookup;
  };
  const checks = await Promise.all(
    parseIssueReferences(body).map(async (reference) => ({
      number: reference.number,
      invalid: !reference.marked && !(await lookUp(reference.number)),
    })),
  );
  return checks.filter(({ invalid }) => invalid).map(({ number }) => number);
}

export const unmarkedReferenceMessage = (number: number) =>
  `#${number} must use a closing keyword (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of/Blocked by).`;

export interface BodyRepair {
  original: string;
  repaired: string;
}

// A marker followed by a comma list of two or more references.
const MARKER_LIST = new RegExp(
  String.raw`(?<![A-Za-z0-9])(${CLOSING_KEYWORD}|refs|part\s+of)([*_]*:?[*_]*[ \t]*)(#\d+(?:[ \t]*,[ \t]*#\d+)+)`,
  "gi",
);
const CLOSING_ONLY = new RegExp(`^(?:${CLOSING_KEYWORD})$`, "i");

function splitList(list: string) {
  return list.split(",").map((item) => item.trim());
}

function repairedList(text: string, match: RegExpExecArray): BodyRepair {
  const [original = "", keyword = "", , list = ""] = match;
  const [first = "", ...rest] = splitList(list);
  const marker = CLOSING_ONLY.test(keyword)
    ? "Refs"
    : keyword.replace(/\s+/g, " ");
  const end = match.index + original.length;
  const atLineEnd = end >= text.length || /^[ \t]*\r?\n/.test(text.slice(end));
  const sentences = [
    `${keyword} ${first}`,
    ...rest.map((reference) => `${marker} ${reference}`),
  ];
  const stop = atLineEnd && text[end - 1] !== "." ? "." : "";
  return { original, repaired: `${sentences.join(". ")}${stop}` };
}

// Repairs what the rule rejects, mechanically and without a lookup: a comma list after a marker that takes one
// reference becomes one marker per reference (a closing keyword keeps only its first reference), and a bare `#N` gets
// `Refs ` in front. A bare `#N` that is a pull request passes the rule but is not told apart here, so it gets `Refs `
// too, which is harmless. A body that already passes comes back unchanged, byte for byte.
export function repairIssueReferences(body: string) {
  const repairs: BodyRepair[] = [];
  let repaired = body;
  const masked = maskCode(repaired, true);
  const lists = [...masked.matchAll(MARKER_LIST)].map((match) => ({
    match,
    repair: repairedList(masked, match),
  }));
  for (const { match, repair } of lists.reverse()) {
    repaired =
      repaired.slice(0, match.index) +
      repair.repaired +
      repaired.slice(match.index + repair.original.length);
    repairs.unshift(repair);
  }
  const bare = scanReferences(maskCode(repaired, true)).filter(
    ({ marked }) => !marked,
  );
  for (const { index, number } of bare.reverse()) {
    repaired = `${repaired.slice(0, index)}Refs ${repaired.slice(index)}`;
    repairs.splice(lists.length, 0, {
      original: `#${number}`,
      repaired: `Refs #${number}`,
    });
  }
  return { body: repaired, repairs };
}
