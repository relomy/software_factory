Setup: run `npm run setup` once per checkout or worktree, before `npm test`. It installs the husky hooks; pre-push runs `npm test`, so save the hook output to a log first, report the failing test names, then fix the check and push again; a retry that passes is not a diagnosis.
Standards: `CODING_STANDARDS.md` before writing or reviewing code. PR titles use its commit-subject format (squash merges reuse the title).
Language: `GLOSSARY.md` and `docs/adr/` before naming things or changing run semantics.
Architecture: `docs/architecture.md`, then `coordinator/README.md` for commands, when touching `coordinator/`.
Tracker: `docs/agents/issue-tracker.md` before any `gh` call or ticket work.
Reviews: `docs/agents/review-dispositions.md` after addressing PR review findings.
Labels: `docs/agents/triage-labels.md` when triaging.
CI: `docs/ci.md` when touching `.github/workflows/` or `CI_RUNNER_MODE`; Seatbelt tests need macOS.
Work: stop and report evidence plus options when evidence contradicts the ticket's mechanism or a settled decision, or an acceptance gate fails; build no alternative.
PRs: end at a ready-for-review PR; the operator merges. Run `npm run check:pr-body -- <file>` on the body file before `gh pr create`.
Tickets: cite code by symbol name (function, test title, constant), not line number, in issues and ticket text; lines drift when other PRs merge.
Reviewing a PR: `docs/agents/pr-review.md`.
