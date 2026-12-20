# 0021: The implement run's review checks every point of the issue, in short turns

Status: accepted 2026-12-20 ([#1292](https://github.com/relomy/software_factory/issues/1292)).

## Context

An implement run ends with a review, and a separate pull request review follows. On 39 pull requests since 2026-12-18 the implement run's review fixed 7 must-fix problems and the pull request review fixed 23, although it came second and took about the same time and tokens. Eight of the 30 broke something the issue spelled out.

The implement run's review worked from one prompt of 22,000 characters, much of it asking for a record of the work: six audit tables, an evidence level for each criterion and a recorded failing run before a criterion counted as tested. On three pull requests with six known problems, all spelled out in their issues, that review had fixed one. A review that first lists every point of the issue and then, in a second turn, tries to show each is not met, found three, in 3 minutes and 466k weighted tokens before any fix (one run on each pull request).

## Decision

1. **The two reviews have different jobs.** The implement run's review asks: is everything the issue asked for there? The pull request review ([ADR 0019](0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)) asks how the change could break.
2. **The implement run's review is short turns of one session,** on the pull request review's turn code (`coordinator/sandcastle-runner/pr-review-turns.ts`), with its own prompts:
   1. **List** (`implement-review-list.md`): every point the issue asks for, numbered and quoted, before any code is opened. The prompt holds the issue and its discussion, and no diff and no pull request description.
   2. **Check** (`implement-review-check.md`): the change against the list, trying to show each point is not met. Browser validation text sits at the end of this prompt, and the turn that asks for missing screenshots follows it.
   3. **Findings** (`implement-review-findings.md`): what was not met or not settled, in the pull request review's result format, with the standards review's breaches (each a confirmed `required` `standards` finding; a smell marked **fix** a confirmed `optional` one; a smell marked **leave** is left out).
   4. **Fix** (`implement-review-fix.md`): the confirmed findings, and a wrong pull request description, returned as the three description fields, all or none.
      There is no settle turn: the check already tries to settle each point.
3. **The first three turns change nothing.** What they leave in the worktree is discarded and recorded (`review-changes-discarded`). A fix turn that fails, or whose reply cannot be used, has its commits discarded; the findings stand unresolved and the review is still posted.
4. **The result is the pull request review's:** the text and findings with a severity, whether each is confirmed and what became of it. It has no criteria, audit or list of test files read. A confirmed `required` finding left unresolved keeps the pull request a draft; one that is not confirmed never does and is shown as suspected. The comment's details hold the list followed by the check.
5. **Fix commits go through the coordinator's final checks and its correction,** as the review's commits did. The repair and step back of #1273 and #1274 stay with the pull request review.
6. **A wrong description is corrected** in the fix turn. One that breaks the pull request text rules gets the existing correction turn once; if it is still unusable the old description stays, the finding stands unresolved, and the run does not fail for it.
7. **The review no longer ends with a question.** An unclear requirement is a point that could not be settled, and is shown under "Check before merging".

## Amends ADR 0020

[ADR 0020](0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md) said a smell is never a finding. A smell marked **fix** is now a confirmed `optional` `standards` finding, which the fix turn may fix and which never holds the pull request. A smell marked **leave** still changes nothing and is not listed. The standards review keeps its own session and prompt, and the review's findings turn receives it as `{{standardsReview}}`. When it fails the comment says so, and nothing else in the run checks the standards.

## Consequences

- The implement run's review no longer asks for the audit, the criteria or an evidence level. Code that reads them stays so that saved runs still render in reports and replays; removing it is a separate issue, after this has run for a while, so that this change is easy to revert.
- The old `review.md` prompt is removed.
- The pull request review is unchanged apart from the browser validation wording both reviews share.
- The operator checks the first five real runs by hand. Codex, and repositories other than this one, are not tested.
