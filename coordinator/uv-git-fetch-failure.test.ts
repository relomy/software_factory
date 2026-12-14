import assert from "node:assert/strict";
import test from "node:test";
import { ungrantedUvGitFetchHint } from "./uv-git-fetch-failure.ts";

const pin = "1".repeat(40);
const failure = (remote: string) =>
  [
    "   Updating https://github.com/fixture/other (main)",
    "error: Failed to download and build a dependency",
    "  cause: Git operation failed",
    "  cause: failed to clone into: /fixture/cache",
    `  cause: failed to fetch commit \`${pin}\``,
    `  cause: process didn't exit successfully: \`/usr/bin/git fetch --force --update-head-ok '${remote}' '+${pin}:refs/commit/${pin}'\` (exit status: 128)`,
    "         --- stderr",
    "         fatal: Could not read from remote repository.",
  ].join("\n");

test("the hint uses the failed fetch remote even when another dependency was updating", () => {
  const diagnostic = failure("https://github.com/Fixture/Dependency.git");
  assert.equal(
    ungrantedUvGitFetchHint(diagnostic, ["https://github.com/fixture/other"]),
    "uv could not fetch GitHub repository fixture/dependency. If it is private, check the operator's setup grant configuration.",
  );
  assert.equal(
    ungrantedUvGitFetchHint(diagnostic, [
      "https://github.com/Fixture/Dependency.git",
    ]),
    undefined,
  );
});

test("ambiguous failures and remotes without a safe GitHub repository identity get a generic hint", () => {
  const generic = "uv could not fetch a Git dependency.";
  for (const remote of [
    "https://github.com.example.invalid/fixture/dependency",
    "https://github.com/fixture/dependency?token=fixture-secret",
    "https://github.com/fixture/%2e%2e",
    "https://github.com/fixture/..",
    "https://github.com/fixture/" + "a".repeat(101),
    "https://github.com/fixture/dependency/extra",
  ]) {
    assert.equal(ungrantedUvGitFetchHint(failure(remote)), generic, remote);
  }
  const diagnostic = failure("https://github.com/fixture/dependency");
  assert.equal(
    ungrantedUvGitFetchHint(diagnostic + "\n" + diagnostic),
    generic,
  );
  assert.equal(
    ungrantedUvGitFetchHint(diagnostic + "\n" + "x".repeat(16_384)),
    undefined,
  );
  assert.equal(
    ungrantedUvGitFetchHint(
      diagnostic.replace("Git operation failed", "unrelated error"),
    ),
    undefined,
  );
});
