- Setup: with the pinned standalone pnpm on `PATH` ([the pnpm pin](coordinator/README.md#the-pnpm-pin)), run `npm run setup` once per checkout or worktree, before `npm test`. `ERR_PNPM_BAD_PM_VERSION` in its output means a stale host pnpm: stop and report it.
- Tests: a behaviour change starts red (`tdd` skill; `docs/TESTING.md` before writing tests). Run focused tests with `node scripts/run-unit-tests.mjs <test-file> [<test-file> ...]` for its concise reporter, timeouts and isolated `HOME` and `TMPDIR`. Before pushing, run the tests for what you touched; CI runs the full suite. `docs/local-checks.md` before changing a local check.
- Failed hook or CI check: save its log first, then report the failing check with its files or test names; a retry that passes is not a diagnosis.
- Implementing: stop and report evidence plus options when evidence contradicts the ticket's mechanism or a settled decision, or an acceptance gate fails.
- Standards: `CODING_STANDARDS.md` before writing or reviewing code.
- Workflow: `docs/WORKFLOW.md` before opening, reviewing or finishing a PR.
- Coordinator: `docs/architecture.md` before changing, running or recovering `coordinator/`.
- CI: `docs/ci.md` when touching `.github/workflows/`; every job runs on a hosted runner and none may name a self-hosted one.

## Agent skills

### Issue tracker

GitHub Issues and PRs through `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five triage roles; factory `agent:*` labels are separate. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.
