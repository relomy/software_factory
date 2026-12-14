import { stripVTControlCharacters } from "node:util";

const cause = String.raw`(?:  cause: |  [├╰]─▶ )`;
const failedFetch = new RegExp(
  String.raw`^${cause}Git operation failed\r?\n(?:${cause}[^\r\n]*\r?\n){0,4}?${cause}process didn't exit successfully: \x60(?:[^\s\x60]+/)?git fetch --force --update-head-ok (?:'([^'\s]+)'|([^'\s]+)) [^\r\n]+\x60 \(exit status: [1-9][0-9]*\)\r?$`,
  "gmu",
);
const githubOrigin =
  /^(?:https:\/\/(?:[^/@\s?#]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9_-]{1,39}\/[a-z0-9_.-]{1,100}?)(?:\.git)?$/iu;

function repository(remote: string) {
  const slug = githubOrigin.exec(remote)?.[1];
  return slug && /^[A-Za-z0-9_./-]+$/u.test(slug) && !/\/\.{1,2}$/u.test(slug)
    ? slug.toLowerCase()
    : undefined;
}

export function ungrantedUvGitFetchHint(
  stderr: string,
  preparedGitOrigins: string[] = [],
) {
  // Only interpret uv's Git error chain. Never copy package names, refspecs,
  // command text, URLs or nested Git stderr into the finding.
  const failures = [
    ...stripVTControlCharacters(stderr.slice(-16_384)).matchAll(failedFetch),
  ];
  const [failure] = failures;
  if (!failure) return;
  const remote = failure[1] ?? failure[2] ?? "";
  const slug = repository(remote);
  if (failures.length !== 1 || !slug)
    return "uv could not fetch a Git dependency.";
  if (preparedGitOrigins.includes(remote)) return;
  return `uv could not fetch GitHub repository ${slug}. If it is private, check the operator's setup grant configuration.`;
}
