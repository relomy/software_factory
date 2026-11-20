// Checks that every `#N` issue reference in a pull request body uses a closing
// keyword or an explicit non-closing marker (see issue #235).
//
// Known limitation: only `#N` references are checked. The `GH-N` form is not.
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
      blank
    )
    .replace(/\r\n?/g, "\n");
  return maskIndentedCode(withoutBlocks).replace(/`+[^`\n]*`+/g, blank);
}

const MARKER =
  /(?:(?<![A-Za-z0-9])(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|refs|part\s+of))[*_]*:?[*_]*\s*$/i;

// A `#N` right after "PR" or "pull request" names a pull request, not an issue.
const PR_MENTION = /(?<![A-Za-z0-9])(?:PRs?|pull\s+requests?)\s*:?\s*$/i;

export function parseIssueReferences(body) {
  const text = maskCode(body);
  const references = [];
  const pattern = /(?<![\w/])#(\d+)\b/g;
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(
      Math.max(0, match.index - MARKER_WINDOW),
      match.index
    );
    references.push({
      number: Number(match[1]),
      marked: MARKER.test(prefix),
      mentionsPullRequest: PR_MENTION.test(prefix),
    });
  }
  return references;
}

export async function checkIssueReferences(body, isPullRequest) {
  const checks = await Promise.all(
    parseIssueReferences(body).map(async (reference) => ({
      number: reference.number,
      invalid: !reference.marked && !(await isPullRequest(reference.number)),
    }))
  );
  return checks.filter(({ invalid }) => invalid).map(({ number }) => number);
}

// Local mode (`npm run check:pr-body -- <file>`): no GitHub API, so a pull
// request number cannot be looked up: a reference needs a marker or a `PR` /
// `pull request` mention directly before it.
function checkBodyFile(file, error) {
  let body;
  try {
    body = readFileSync(file, "utf8");
  } catch (failure) {
    error(`Could not read ${file}: ${failure.message}`);
    return 1;
  }
  const unmarked = parseIssueReferences(body).filter(
    ({ marked, mentionsPullRequest }) => !marked && !mentionsPullRequest
  );
  for (const { number } of unmarked) {
    error(
      `#${number} must use a closing keyword (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of), or follow "PR" or "pull request" if it is a pull request.`
    );
  }
  return unmarked.length ? 1 : 0;
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchJson = fetch,
  error = console.error,
} = {}) {
  if (argv[0]?.startsWith("-")) {
    error("Usage: pr-issue-references.mjs <body-file>");
    return 2;
  }
  if (argv[0]) return checkBodyFile(argv[0], error);
  const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
  const get = (path) =>
    fetchJson(`${apiUrl}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
      },
    });
  try {
    if (!/^\d+$/.test(env.PR_NUMBER ?? ""))
      throw new Error("PR_NUMBER must be the pull request number.");
    // The current body, not the event payload, so a re-run sees later edits.
    const pullResponse = await get(`pulls/${env.PR_NUMBER}`);
    if (!pullResponse.ok)
      throw new Error(
        `Could not read pull request #${env.PR_NUMBER}: GitHub returned ${pullResponse.status}.`
      );
    const body = (await pullResponse.json()).body ?? "";
    const invalid = await checkIssueReferences(body, async (number) => {
      const response = await get(`issues/${number}`);
      if (!response.ok)
        throw new Error(
          `Could not resolve #${number}: GitHub returned ${response.status}. If #${number} is not an issue reference, such as a hex colour, wrap it in backticks.`
        );
      return Boolean((await response.json()).pull_request);
    });
    for (const number of invalid) {
      error(
        `#${number} must use a closing keyword (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of).`
      );
    }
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
