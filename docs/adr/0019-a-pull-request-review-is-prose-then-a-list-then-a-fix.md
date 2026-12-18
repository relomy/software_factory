# 0019: A pull request review is prose, then a list, then a fix

Status: accepted 2026-12-18 ([#1235](https://github.com/relomy/software_factory/issues/1235)).

## Context

A factory pull request gets two reviews: one inside the implement run, then an automatic one (`--review-pr`). Both used `coordinator/prompts/review.md` on the same model, so the second shared the first one's blind spots, and the prompt (24.7k characters before anything is filled in) spent much of the review on a criteria table, red runs and an audit.

Measured 2026-12-18 on Sonnet, two runs of each prompt per pull request, on 15 known defects in 14 pull requests: on 5 recent pull requests (both at high effort) the current prompt raised 0 and 0 of 5 and a one-page prompt raised 3 and 4 of 5; on 10 older defects it raised 1 and 1 of 10, against 7 and 6 of 10. The older runs of the current prompt were at default effort and the one-page runs were outside the factory sandbox. "Raised" includes suspicions: 3 and 7 of 15 were confirmed by running or tracing. One miss, #1234 (a refused inline comment stopped the App session's GitHub access), was passed over by every run, because each saw the `try`/`catch` and took the failure as handled. So this raises more and does not replace a person's review of risky changes.

## Decision

`--review-pr` (the automatic review, and a review asked for with `agent:review`) uses `coordinator/prompts/pr-review.md` in up to three turns of one session. The review inside an implement run, its audit and its gate do not change.

1. **Review, in prose.** The one-page prompt has no result schema and no mention of a result format or of fixing. The phase stays `review`, so `CLAUDE_EFFORT_BY_PHASE` still pins high effort and the evidence files keep their names.
2. **List.** The same session is resumed once (`prompts/pr-review-list.md`) and asked for the findings already written, with nothing new. The result is `reviewed` with `findings` (`axis`, `title`, `path`, `line`, `body`, `severity`, `confirmed`) or `blocked` with a `blocker`. There is no `criteria`, `audit`, `testFilesRead`, `question` or pull request text.
3. **Fix.** Only when the list holds a `confirmed` finding, the list is saved first, then the session is resumed with `prompts/pr-review-fix.md` and only the confirmed findings. The turn returns `fixed` or `unresolved` with a `reason` per finding, by its number; it cannot add, drop or reword one (a dropped one stands unresolved, an invented number is ignored). Suspicions are never fixed.

### A resumed turn cannot be given a result schema

The schema is a launch flag (`--json-schema` for Claude, `--output-schema` for Codex), and Sandcastle appends the first turn's flags to the resumed turn's command. So the first turn is launched with no schema, and the second and third replies are read as `<factory-result>` blocks by the existing result reader (`agent-result-reading.ts`) under their own shape checks (`pr-review-result.ts`). The second turn's one existing Correction turn covers an unusable list. The third turn has no correction: an unusable reply is a failed fix.

### Disposition and hold

A finding is `fixed` or `unresolved`. A `required` finding that is not `confirmed` is saved as `optional`. Only a `required`, `confirmed` and `unresolved` finding holds the pull request as a draft, through the existing gate (`reviewOutcome`, with `prReview`). Everything else ends the run `human-review` with the pull request ready.

### What the fix turn may leave

- A first turn that writes nothing fails the phase: its empty list would read as a clean review.
- The first two turns change nothing. Commits, changed files or untracked files they leave, or another commit left checked out, are discarded by the runner before the fix turn, and the run record gets a `review-changes-discarded` event.
- The coordinator runs the configured checks (and the hook gate) on the fix commits, with no correction cycle (`fixChecks`). If the turn fails, its reply is unusable, it leaves uncommitted changes, it rewrites the reviewed commits, it fixes nothing, or the checks fail, all of its commits are discarded and every finding stands as `unresolved`. The finished review is never lost. The run's own abort still ends the run.
- The pull request body keeps its text; only the footer's `Head` is updated. A reviewer commit with no body text is not a `failed` run here, and the "corrected the pull request body" line is never printed.
- A finding on a file the fix commits changed is not posted inline (its line may have moved) and stays in the summary.

### The comment

It shows the first turn's prose as the review's details (through `neutralizeMarkers`), then "Check before merging": the findings that hold, "Suspected, not confirmed", then "Minor"; fixed findings are listed separately with their commit. No audit, test-file or criteria flag is raised: this review was never asked for them. A review with nothing left says so.

## Consequences

- The review is shaped by finding problems, not by having to fix or to fill a table.
- A pull request review no longer records criteria or an audit; its run record carries findings, with `reviewPrReview` set so the report, `run-record` and the replay read it as findings.
- The browser validation text still follows "The review", and the screenshot follow-up still runs, before the list. The follow-up asks only for the screenshots. The validation text was written for `review.md` and names `details` and the audit; it has not been reworded.
- Two reviews of one model still share blind spots. This raises more; it does not replace a person's review of risky changes.
