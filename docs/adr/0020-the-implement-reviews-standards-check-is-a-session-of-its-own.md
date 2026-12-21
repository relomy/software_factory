# 0020: The implement run's standards check is a session of its own

Status: accepted 2026-12-18 ([#1245](https://github.com/relomy/software_factory/issues/1245)). Amended by [ADR 0021](0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md): the review's turns are now list, check, findings and fix, and a smell marked **fix** is an `optional` standards finding. That replaces decision 3, and the part of decision 5 where the review checks `CODING_STANDARDS.md` itself: when the standards review fails, nothing else in the run checks the standards.

## Context

The implement run's review (the old `review.md` prompt (removed in #1292)) checked spec, correctness, standards and simplification, then fixed and filled in a long result, all in one prompt. Standards got lost in it. On #1242 the prompt held all of `CODING_STANDARDS.md`, the change broke a written rule (a private module's tests go through its parent), and the review reported "Standards: None".

A session whose only job was the standards found that breach in 6 of 6 runs on the same change, across two wordings of the prompt, and passed a clean change in 4 of 4. Each took 37 to 83 seconds. Every run read the whole standards file first, because the prompt orders it to.

## Decision

1. **A standards review runs first, in its own fresh session,** at the start of the implement run's `review` phase, in the same task worktree and sandbox, with the same model and effort. Its prompt is `coordinator/prompts/standards-review.md`, which also holds the smell list: the one copy.
2. **It is prose and read-only.** It has no result schema. Whatever it leaves in the worktree is discarded and recorded (`discardLeftBehind`, a `review-changes-discarded` event with `after: "standards"`). Its answer is its final message only.
3. **The review acts on it.** `review.md` receives the answer as `{{standardsReview}}`, data in place of the pasted standards. Stage 3 takes each breach as a `standards` finding and checks it against the code. The review fixes them last, after its spec and correctness fixes. A breach is `required`, as a break of a written rule is. Smells marked **fix** go in one separate commit, followed by the tests for the files touched, and are undone and reported as left if they break a test or grow. Smells marked **leave** change nothing. A smell is never a finding, so it never holds the pull request and is never listed under "Check before merging".
4. **The comment shows it** in one collapsed section with the verdict in its title: the final message, redacted and with markers neutralised like other model text. "Rules this review wanted and could not find" is visible there, and nothing acts on it.
5. **A failed standards review does not fail the run.** After an error, a timeout or an empty answer the review runs with a notice that no standards review is available and checks `CODING_STANDARDS.md` itself, and the comment says the standards review did not run. The run's own abort still ends the phase.
6. **A repository with no `CODING_STANDARDS.md`** still gets the session, with one line saying so and that only steps 2, 5 and 6 apply, with the verdict `PASS`.

Pull request reviews (`--review-pr`, `agent:review`) do not change.

### Why a separate session

It is not a turn of the review's session. A session that starts as prose can be resumed with a result schema (`sandbox.run` with `resumeSession`, ADR 0019), but only after its first turn. The decision stands: the standards check is a different job from the review, so it stays a session of its own. It runs as prose, and the review starts afterwards with its own schema.

### Records

- The audit's command record holds the review session's commands only: the standards session's record is marked `standardsReview` and left out of `reviewSessionCommands`. Token use and timing count both sessions, because the record keeps both and the phase attempt spans both.
- The standards session's transcript and raw output are kept in the run's diagnostics as `<task>-review-<attempt>-standards.raw.log` and its `.stream.jsonl`, and its evidence file is captured like a turn's.

## Consequences

- The review prompt is shorter: no pasted standards file and no smell list.
- An implement run's review costs one more model session, 37 to 83 seconds in the measured runs.
- A model that breaks a rule the standards session finds is held to it by the existing gate, because a breach is a `required` finding.
