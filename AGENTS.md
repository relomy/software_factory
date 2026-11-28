- Setup: run `npm run setup` once per checkout or worktree, before `npm test`.
- Tests: run focused tests with `node scripts/run-unit-tests.mjs <test-file> [<test-file> ...]` for the repository's concise reporter and timeout handling (it also isolates `HOME` and `TMPDIR`). Before pushing, run the tests for what you touched; CI runs the full suite. Seatbelt tests skip off macOS. Read `docs/TESTING.md` for details and before writing tests that spawn processes (time budgets).
- Failed hook or CI check: save its log first, then report the failing check with its files or test names; a retry that passes is not a diagnosis.
- Implementing: stop and report evidence plus options when evidence contradicts the ticket's mechanism or a settled decision, or an acceptance gate fails.
- Standards: `CODING_STANDARDS.md` before writing or reviewing code.
- Workflow: `docs/WORKFLOW.md` before opening, reviewing or finishing a PR.
- Coordinator: `docs/architecture.md` before changing, running or recovering `coordinator/`.
- CI: `docs/ci.md` when touching `.github/workflows/` or `CI_RUNNER_MODE`.

## Agent skills

### Issue tracker

GitHub Issues and PRs through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five triage roles; factory `agent:*` labels are separate. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.
