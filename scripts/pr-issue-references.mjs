import { readFile } from "node:fs/promises";

function maskCode(body) {
  return body
    .replace(
      /```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)/g,
      (block) => block.replace(/[^\n]/g, " ")
    )
    .replace(/`+[^`\n]*`+/g, (span) => span.replace(/[^\n]/g, " "))
    .replace(/^(?: {4,}|\t)[^\n]*/gm, (line) => line.replace(/[^\n]/g, " "));
}

export function parseIssueReferences(body) {
  const text = maskCode(body);
  const references = [];
  const pattern = /(?<![\w/])#(\d+)\b/g;
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(Math.max(0, match.index - 40), match.index);
    const marked =
      /(?:\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)|\brefs|\bpart\s+of)\s*$/i.test(
        prefix
      );
    references.push({ number: Number(match[1]), marked });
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

async function main() {
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, "utf8")
  );
  const body = event.pull_request?.body ?? "";
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  const invalid = await checkIssueReferences(body, async (number) => {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/issues/${number}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
        },
      }
    );
    if (!response.ok)
      throw new Error(
        `Could not resolve #${number}: GitHub returned ${response.status}`
      );
    return Boolean((await response.json()).pull_request);
  });
  if (invalid.length) {
    for (const number of invalid) {
      console.error(
        `#${number} must use a closing keyword (Fixes/Closes/Resolves) or an explicit non-closing marker (Refs/Part of).`
      );
    }
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
