import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./pr-issue-references.mjs";

// A draft check run without GITHUB_TOKEN gets 404 (or 401/403) for a private
// repository's issue. The error must name the unset token, not "not found";
// with a token, a 404 keeps the plain not-found message.

async function unresolvedDraft(
  env: Record<string, string>,
  status: number,
): Promise<{ code: number; message: string }> {
  const errors: string[] = [];
  const code = await main({
    argv: ["--body-file", "draft.md"],
    env: { GITHUB_REPOSITORY: "o/r", ...env },
    readFile: () => "see #123",
    fetchJson: async () => new Response(null, { status }),
    error: (message: string) => errors.push(message),
  });
  return { code, message: errors.join("\n") };
}

test("a 404 without GITHUB_TOKEN names the unset token and the fix", async () => {
  const { code, message } = await unresolvedDraft({}, 404);
  assert.equal(code, 1);
  assert.match(message, /Could not resolve #123: GitHub returned 404/);
  assert.match(message, /GITHUB_TOKEN is unset/);
  assert.match(
    message,
    /private repository hides issues from unauthenticated requests/,
  );
  assert.match(
    message,
    /GITHUB_TOKEN="\$\(gh auth token\)" node scripts\/pr-issue-references\.mjs --body-file <path>/,
  );
});

for (const status of [401, 403]) {
  test(`a ${status} without GITHUB_TOKEN also names the unset token`, async () => {
    const { code, message } = await unresolvedDraft({}, status);
    assert.equal(code, 1);
    assert.match(message, new RegExp(`GitHub returned ${status}`));
    assert.match(message, /GITHUB_TOKEN is unset/);
  });
}

test("a 404 with GITHUB_TOKEN keeps the not-found message", async () => {
  const { code, message } = await unresolvedDraft({ GITHUB_TOKEN: "t" }, 404);
  assert.equal(code, 1);
  assert.equal(
    message,
    "Could not resolve #123: GitHub returned 404. If #123 is not an issue reference, such as a hex colour, wrap it in backticks.",
  );
});
