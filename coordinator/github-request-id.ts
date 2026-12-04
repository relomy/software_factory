// GitHub's request ID (`x-github-request-id`), the one response header a GitHub failure may report: colon-separated
// hexadecimal fields, so no other header, body or credential text can pass for one. The gh runner reads it from gh's
// API debug log, the unattended writer boundary checks it again, and the GitHub App writer reads it from responses.
export function githubRequestId(value: unknown) {
  return typeof value === "string" &&
    /^[0-9A-F]{1,16}(?::[0-9A-F]{1,16}){0,7}$/iu.test(value)
    ? value
    : undefined;
}
