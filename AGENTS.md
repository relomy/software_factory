Setup: run `npm run setup` once per checkout or worktree, before `npm test`. It installs the husky commit-msg and pre-commit hooks. There is no pre-push hook: before pushing, run the tests for what you touched. CI runs the full suite and is the gate, and the operator merges only on a green CI check.
Hook failure (commit-msg, pre-commit): save the hook output to a log first and report the failing check and files; a retry that passes is not a diagnosis. For a failed CI check, save its log and report the failing test names.
Standards: `CODING_STANDARDS.md` before writing or reviewing code. PR titles use its commit-subject format (squash merges reuse the title).
Language: `GLOSSARY.md` and `docs/adr/` before naming things or changing run semantics.
Architecture: `docs/architecture.md`, then `coordinator/README.md` for commands, when touching `coordinator/`.
Tracker: `docs/agents/issue-tracker.md` before any `gh` call or ticket work.
Reviews: `docs/agents/review-dispositions.md` after addressing PR review findings.
Labels: `docs/agents/triage-labels.md` when triaging.
CI: `docs/ci.md` when touching `.github/workflows/` or `CI_RUNNER_MODE`; Seatbelt tests need macOS.
Work when implementing: stop and report evidence plus options when evidence contradicts the ticket's mechanism or a settled decision, or an acceptance gate fails.
PRs: write the body from `coordinator/prompts/pr-template.md`; end at a ready-for-review PR; the operator merges.
Tickets: cite code by symbol name (function, test title, constant), not line number, in issues and ticket text; lines drift when other PRs merge.
Reviewing a PR: `docs/agents/pr-review.md`.
