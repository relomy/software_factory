// The one line of a failed check's output that the review comment quotes, and the comment's line for each outcome of the
// checks on a review's fix commits (ADR 0019).
import assert from "node:assert/strict";
import test from "node:test";
import { firstErrorLine, fixChecksNote } from "./review-fix-checks.ts";

test("the first error line is the first line after the last script banner, skipping progress lines", () => {
  const lint =
    "check-01 exited with code 1\n> factory@1 check\n> npm run lint && npm run typecheck\n\n> factory@1 lint\n> oxlint --deny-warnings\n\nLinting 1024 files...\n\n  x ts-standard(max-llm-tokens): File is estimated at 5170 LLM tokens\n   ,-[coordinator/a.ts:1:1]";
  assert.equal(
    firstErrorLine(lint),
    "x ts-standard(max-llm-tokens): File is estimated at 5170 LLM tokens",
  );
  const format =
    "check-01 exited with code 1\n> factory@1 format:check\n> oxfmt --check .\n\nChecking formatting...\ncoordinator/a.ts\nFormat issues found in above 1 files.";
  assert.equal(firstErrorLine(format), "coordinator/a.ts");
});

test("output with no banner gives its first line, a long line is cut, and no output gives none", () => {
  assert.equal(
    firstErrorLine("check-02 exited with code 2\nboom\nmore"),
    "boom",
  );
  assert.equal(
    firstErrorLine(`check-02 exited with code 2\n${"x".repeat(500)}`).length,
    201,
  );
  assert.equal(firstErrorLine("check-02 exited with code 2"), "");
});

test("a repaired run names the repair commit by its first seven characters", () => {
  const failure = {
    passed: false as const,
    kind: "introduced" as const,
    command: "npm run check",
    finding: "check-01 exited with code 1\nbad",
    output: "",
  };
  assert.equal(
    fixChecksNote({
      head: "f".repeat(40),
      failure,
      repair: { ran: true, commit: "abc1234def", passed: true },
      kept: true,
    }),
    'The fixes first failed "npm run check"; the review repaired them in abc1234.',
  );
});
