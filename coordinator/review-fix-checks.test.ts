// The one line of a failed check's output that the review comment quotes, and the comment's line for each outcome of the
// checks on a review's fix commits (ADR 0019).
import assert from "node:assert/strict";
import test from "node:test";
import {
  firstErrorLine,
  fixChecksNote,
  type FixChecksFailure,
  type FixChecksRecord,
} from "./review-fix-checks.ts";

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

test("output with no banner gives its first line, and no output gives none", () => {
  assert.equal(
    firstErrorLine("check-02 exited with code 2\nboom\nmore"),
    "boom",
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
    "The fixes first failed `npm run check`; the review repaired them in abc1234.",
  );
});

const failed = (
  finding: string,
  command = "npm run check",
): FixChecksFailure => ({
  passed: false,
  kind: "introduced",
  check: "check-01",
  command,
  finding,
  output: "",
});
const discarded = (
  failure: FixChecksFailure,
  repair: FixChecksRecord["repair"] = {
    ran: true,
    commit: "abc1234",
    passed: false,
  },
) => fixChecksNote({ head: "f".repeat(40), failure, repair, kept: false });

test("the first error line is public text: a host path, a mention, an image, a closing tag and a marker are neutralised", () => {
  const note = discarded(
    failed(
      "check-01 exited with code 1\n> npm run check\n/Users/alice/work/src/a.ts: @octocat ![x](https://evil.example/a.png) </details> <!-- factory:run -->",
    ),
  );
  assert.doesNotMatch(note, /\/Users\/alice/u);
  assert.doesNotMatch(note, /@octocat/u);
  assert.doesNotMatch(note, /!\[x\]\(/u);
  assert.doesNotMatch(note, /<\/details>/u);
  assert.doesNotMatch(note, /<!--/u);
  assert.match(
    note,
    /^Fixes discarded: `npm run check` still failed after one repair\. /u,
  );
});

test("a long first error line is cut, escapes included", () => {
  const note = discarded(
    failed(`check-01 exited with code 1\n${"word ".repeat(200)}`),
  );
  assert.ok(note.length < 300, String(note.length));
  assert.match(note, /…$/u);
});

test("the command is named in a code span a backtick in it cannot close", () => {
  const note = discarded(
    failed("check-01 exited with code 1\nboom", "echo `date` && npm test"),
  );
  assert.match(
    note,
    /^Fixes discarded: ``echo `date` && npm test`` still failed/u,
  );
});

test("a repair whose commit fails the hook gate gets the hook gate line, not a failed check", () => {
  const hook: FixChecksFailure = {
    passed: false,
    kind: "hook-gate",
    finding: "",
    output: "",
  };
  assert.equal(
    discarded(hook),
    "Fixes discarded: a commit skipped the repository's hooks.",
  );
});

test("a run that stepped back names the kept commit, the command and the first error line", () => {
  const failure = {
    passed: false as const,
    kind: "introduced" as const,
    command: "npm run check",
    finding: "check-01 exited with code 1\n> npm run check\nsrc/a.ts is long",
    output: "",
  };
  assert.equal(
    fixChecksNote({
      head: "f".repeat(40),
      failure,
      repair: { ran: true, commit: "e".repeat(40), passed: false },
      kept: true,
      steppedBack: {
        head: "abc1234" + "0".repeat(33),
        dropped: ["d".repeat(40)],
        checked: [{ commit: "abc1234" + "0".repeat(33), passed: true }],
      },
    }),
    "Kept the fixes up to abc1234 and dropped the later ones: `npm run check` still failed after one repair. src/a.ts is long",
  );
});
