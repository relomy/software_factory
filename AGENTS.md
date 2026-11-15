Setup: run `npm run setup` once per checkout or worktree, before `npm test`. It installs the husky hooks; pre-push runs `npm test`, so fix the failing check and push again (bypass is not allowed, see `CODING_STANDARDS.md`).
Standards: `CODING_STANDARDS.md` for implementing or reviewing. PR titles use its commit-subject format (squash merges reuse the title).
Language: `GLOSSARY.md` and `docs/adr/` before naming things or changing run semantics.
Architecture: `docs/architecture.md`, then `coordinator/README.md` for commands, when touching `coordinator/`.
Tracker: `docs/agents/issue-tracker.md` for tickets, `gh` use and writer identity (`FACTORY_WRITER_TOKEN`).
Labels: `docs/agents/triage-labels.md` when triaging.
CI: `docs/ci.md` when touching `.github/workflows/` or `CI_RUNNER_MODE`; Seatbelt tests need macOS.
