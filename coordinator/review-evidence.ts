// The coordinator's evidence rules over a review: which paths are test files, whether a `tested` criterion has a proven
// red run in the review session's command record, and the check of the diff's test files against those the review read.

import { commandFailed, type ModelCommand } from "./model-commands.ts";
import type { ReviewCriterion, ReviewFindingSet } from "./review-findings.ts";
import { auditFlags, sameCommand, type ReviewAudit } from "./review-audit.ts";
import { BARRIER_WORD, type TestFileCheck } from "./review-gate.ts";

/** Whether a path is a test file: a `.test.` or `.spec.` file, a `_test` or `test_` file, or one under a test directory. */
export const isTestPath = (path: string) =>
  /(?:^|\/)(?:tests?|__tests__)\//u.test(path) ||
  /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path) ||
  /_test\.[a-z]+$/u.test(path) ||
  /(?:^|\/)test_[^/]*$/u.test(path);

/** What the coordinator knows that the review does not say: the commands the review session ran (absent when the
 * record is unavailable, in which case no `tested` criterion can be proven and each is downgraded) and the diff's test
 * files (absent when the diff could not be listed). */
export interface ReviewEvidence {
  commands?: readonly ModelCommand[];
  diffTestFiles?: readonly string[];
  /** The diff's test files that are moves (renames with unchanged assertions); the audit asks no row for them. */
  movedTestFiles?: readonly string[];
  /** The pull request body, which the audit's claims table is expected to cover when it has text. */
  pullRequestBody?: string;
}

const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/u;
// A trailing redirect (`2>&1`, `> out.log`) leaves the exit code as it was; a pipe does not (the last command's wins).
const TRAILING_REDIRECT = /(?:\s+\d*>&\d+|\s*\d?>>?\s*[^\s;&|<>]+)+\s*$/u;
// A command that chains, pipes or backgrounds another is not a run of the test command it contains.
const SHELL_CHAINING = /[;&|\n]/u;

// The command as the test it runs: a leading `cd <dir> &&` and surrounding whitespace stripped, or undefined when what
// is left chains another command (`false && npm test`, `a; npm test`, `npm test | tail`).
function bareTestCommand(command: string): string | undefined {
  const bare = command
    .trim()
    .replace(LEADING_CD, "")
    .replace(TRAILING_REDIRECT, "")
    .trim();
  return SHELL_CHAINING.test(bare) ? undefined : bare;
}

// Why a `tested` criterion is not proven red, or undefined when it is. A heuristic: the record holds the named command
// failing, then the same command passing. It cannot see what the reviewer reverted, since a revert made with the Edit
// tool is invisible to the command record, so no mutation step is required.
function redRunGap(
  item: ReviewCriterion,
  commands: readonly ModelCommand[] | undefined,
): string | undefined {
  const run = item.redRun;
  if (!run)
    return "no recorded red run (the command, its failing exit status and what was reverted or mutated)";
  if (run.exitCode === 0)
    return "the recorded red run did not exit with a failing status";
  if (!commands) return "command record unavailable";
  const wanted = bareTestCommand(run.command) ?? run.command.trim();
  const ran = commands.flatMap((entry, index) =>
    bareTestCommand(entry.command) === wanted ? [{ entry, index }] : [],
  );
  const red = ran.find(({ entry }) => commandFailed(entry));
  const restored = red
    ? ran.some(({ entry, index }) => index > red.index && !commandFailed(entry))
    : false;
  return red && restored
    ? undefined
    : `the command record shows no failing run of \`${wanted}\` followed by a passing run`;
}

// Why an `unverified` row is not proven, or undefined when it is. `sandbox` needs the audit to show the attempt: a
// `couldNotRun` row for the same command whose error names a barrier, or a failed `commandsRun` row for it.
function unverifiedGap(
  item: ReviewCriterion,
  audit: ReviewAudit | undefined,
): string | undefined {
  if (item.barrier === undefined || item.barrier === null)
    return "no barrier named";
  if (item.barrier === "human-step" || item.barrier === "input")
    return undefined;
  if (item.barrier !== "sandbox") return `unknown barrier "${item.barrier}"`;
  const command = item.command;
  if (command === undefined || command.trim() === "")
    return "a sandbox barrier names no command";
  const proven =
    audit?.couldNotRun.some(
      (row) =>
        sameCommand(row.command, command) && BARRIER_WORD.test(row.error),
    ) ||
    audit?.commandsRun.some(
      (row) =>
        sameCommand(row.command, command) &&
        (row.result === "failed" || row.result === "error"),
    );
  return proven
    ? undefined
    : `no couldNotRun row naming a barrier, and no failed commandsRun row, for \`${command}\``;
}

/** The review as the coordinator holds it: a `tested` criterion without a proven red run becomes `inferred`, with
 * the reason it was downgraded (the self-report alone never proves one, so an unavailable command record downgrades
 * every `tested` criterion); an `unverified` row whose attempt the audit does not prove becomes `partial`, with the
 * reason it is unproven. A review that recorded no test files over a diff that has some is marked, and so is a diff
 * whose test files could not be listed. The audit's flags are raised here too (flag-only). */
export function assessReview(
  review: ReviewFindingSet,
  {
    commands,
    diffTestFiles,
    movedTestFiles,
    pullRequestBody,
  }: ReviewEvidence = {},
): ReviewFindingSet & { criteria: ReviewCriterion[] } {
  const assess = (item: ReviewCriterion): ReviewCriterion => {
    if (item.evidence === "unverified") {
      const unproven = unverifiedGap(item, review.audit);
      return unproven === undefined
        ? item
        : { ...item, evidence: "partial", unproven };
    }
    const gap =
      item.evidence === "tested" ? redRunGap(item, commands) : undefined;
    return gap === undefined
      ? item
      : {
          ...item,
          evidence: "inferred",
          reason: item.reason ?? gap,
          downgraded: gap,
        };
  };
  return {
    ...review,
    criteria: (review.criteria ?? []).map(assess),
    testFileCheck: testFileCheckOfDiff(diffTestFiles, review.testFilesRead),
    auditFlags: auditFlags(review.audit, {
      commands,
      diffTestFiles,
      movedTestFiles,
      pullRequestBody,
    }),
  };
}

export function testFileCheckOfDiff(
  diffTestFiles: readonly string[] | undefined,
  testFilesRead: readonly string[] | undefined,
): TestFileCheck {
  if (diffTestFiles === undefined) return "unlisted";
  return diffTestFiles.length > 0 && (testFilesRead?.length ?? 0) === 0
    ? "unread"
    : "read";
}
