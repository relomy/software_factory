// Checks that every `#N` issue reference in a pull request body uses a closing
// keyword (Fixes/Closes/Resolves) or an explicit non-closing marker
// (Refs/Part of/Blocked by) (see issue #235). Each marker takes one reference,
// except the documented `Blocked by: #1, #2` line, which takes a
// comma-separated list.
//
// Known limitation: only `#N` references are checked. The `GH-N` form is not.
//
// Two modes: with PR_NUMBER it checks the pull request's current body from the
// API (the issue-reference step of the CI job); with `--body-file <path|->` it
// checks a draft body before `gh pr create`.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// How far back from a reference to look for its keyword or marker.
const MARKER_WINDOW = 40;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]/;

const blank = (text) => text.replace(/[^\n]/g, " ");

function indentWidth(line) {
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
function maskIndentedCode(text) {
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

function maskCode(body) {
  const withoutBlocks = body
    .replace(
      /```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)|<!--[\s\S]*?(?:-->|$)/g,
      blank,
    )
    .replace(/\r\n?/g, "\n");
  return maskIndentedCode(withoutBlocks).replace(/`+[^`\n]*`+/g, blank);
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

export function parseIssueReferences(body) {
  const text = maskCode(body);
  const references = [];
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
      marked: MARKER.test(prefix) || BLOCKED_BY_LIST.test(line),
    });
  }
  return references;
}

export async function checkIssueReferences(body, isPullRequest) {
  const checks = await Promise.all(
    parseIssueReferences(body).map(async (reference) => ({
      number: reference.number,
      invalid: !reference.marked && !(await isPullRequest(reference.number)),
    })),
  );
  return checks.filter(({ invalid }) => invalid).map(({ number }) => number);
}

const USAGE =
  "Usage: pr-issue-references.mjs [--body-file <path|->]  (no flag: read PR_NUMBER's body from the API)";

// `--body-file <path>` checks a draft body before the pull request exists;
// `-` reads stdin. Returns undefined without the flag.
function bodyFileArgument(argv) {
  if (!argv.length) return undefined;
  const [flag, path, ...rest] = argv;
  if (flag !== "--body-file" || !path || rest.length) throw new Error(USAGE);
  return path;
}

const readBodyFile = (path) => readFileSync(path === "-" ? 0 : path, "utf8");

// The GitHub REST client for `env`: `get("issues/5")` requests that path of
// `GITHUB_REPOSITORY`. The hook (`pr-reference-hook.ts`) builds its own.
export function createApi(env, fetchJson = fetch) {
  const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
  return (path) => {
    if (!env.GITHUB_REPOSITORY)
      throw new Error(
        "GITHUB_REPOSITORY (owner/name) is needed to look up an unmarked #N.",
      );
    return fetchJson(`${apiUrl}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        // A draft check may run without a token; a private repository then
        // answers 404 and the lookup error below says so.
        ...(env.GITHUB_TOKEN
          ? { authorization: `Bearer ${env.GITHUB_TOKEN}` }
          : {}),
      },
    });
  };
}

// Whether `#number` is a pull request. Throws when the API cannot say. Without
// a token, a private repository answers 404 (or 401/403) for its own issues, so
// that failure names the unset GITHUB_TOKEN and the fix; the token is never
// printed.
export function createIsPullRequest(get, { tokenSet }) {
  return async (number) => {
    const response = await get(`issues/${number}`);
    if (!response.ok && !tokenSet && [401, 403, 404].includes(response.status))
      throw new Error(
        `Could not resolve #${number}: GitHub returned ${response.status}, and GITHUB_TOKEN is unset. A private repository hides issues from unauthenticated requests, so #${number} may exist. Re-run with a token: GITHUB_TOKEN="$(gh auth token)" node scripts/pr-issue-references.mjs --body-file <path>. If #${number} is not an issue reference, such as a hex colour, wrap it in backticks.`,
      );
    if (!response.ok)
      throw new Error(
        `Could not resolve #${number}: GitHub returned ${response.status}. If #${number} is not an issue reference, such as a hex colour, wrap it in backticks.`,
      );
    return Boolean((await response.json()).pull_request);
  };
}

export const unmarkedReferenceMessage = (number) =>
  `#${number} must use a closing keyword (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of/Blocked by).`;

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchJson = fetch,
  readFile = readBodyFile,
  error = console.error,
} = {}) {
  const get = createApi(env, fetchJson);
  try {
    const bodyFile = bodyFileArgument(argv);
    let body;
    if (bodyFile === undefined) {
      if (!/^\d+$/.test(env.PR_NUMBER ?? ""))
        throw new Error("PR_NUMBER must be the pull request number.");
      // The current body, not the event payload, so a re-run sees later edits.
      const pullResponse = await get(`pulls/${env.PR_NUMBER}`);
      if (!pullResponse.ok)
        throw new Error(
          `Could not read pull request #${env.PR_NUMBER}: GitHub returned ${pullResponse.status}.`,
        );
      body = (await pullResponse.json()).body ?? "";
    } else {
      body = readFile(bodyFile);
    }
    const invalid = await checkIssueReferences(
      body,
      createIsPullRequest(get, { tokenSet: Boolean(env.GITHUB_TOKEN) }),
    );
    for (const number of invalid) error(unmarkedReferenceMessage(number));
    return invalid.length ? 1 : 0;
  } catch (failure) {
    error(failure.message);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await main();
}
