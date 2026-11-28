export function uvFetchDiagnostic(remote: string) {
  return [
    "error: Failed to download and build a dependency",
    "  cause: Git operation failed",
    "  cause: failed to fetch branch or tag `main`",
    `  cause: process didn't exit successfully: \`/usr/bin/git fetch --force --update-head-ok '${remote}' '+refs/heads/main:refs/remotes/origin/main'\` (exit status: 128)`,
    "         --- stderr",
    "         fatal: raw-output-fixture",
  ].join("\n");
}
