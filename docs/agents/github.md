# GitHub work

This page routes GitHub work in this repository to the doc that covers it.

- Issues and PRs through `gh` (reading, filing, editing, commenting, blocking): [issue-tracker.md](issue-tracker.md).
- Writing issue or ticket text: cite code by symbol name (function, test title, constant), not line number; lines drift when other PRs merge.
- Triaging or applying labels: [triage-labels.md](triage-labels.md) (applying a request label, `agent:implement`, `agent:explore` or `agent:review`, can start a factory run: [Request labels](../ci.md#request-labels)).
- Opening a PR: title in the commit-subject format from [CODING_STANDARDS.md](../../CODING_STANDARDS.md) (squash merges reuse it); body from [pr-template.md](../../coordinator/prompts/pr-template.md).
- Reviewing a PR: [pr-review.md](pr-review.md).
- After addressing review findings, before marking the PR ready: [review-dispositions.md](review-dispositions.md).
