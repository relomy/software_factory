Fresh checkout or worktree: run `npm run setup` before `npm test`.

## Coding standards

Reviewers and implementers follow `CODING_STANDARDS.md`.

PR titles must use the commit subject format in `CODING_STANDARDS.md`, because squash merges use the PR title as the commit subject on main.

## Agent skills

### Issue tracker

GitHub Issues on this repo's `origin`, via `gh`. Factory tickets live here. Autonomous factory writes use an explicitly supplied scoped credential (`FACTORY_WRITER_TOKEN`) when given, and otherwise fall back to the operator's current `gh` login; the writer identity is always recorded in the run state and ended-run report (operator decision 2026-11-09, while credential provisioning in #1 is deferred). Human operator setup actions may deliberately use the operator's existing `gh` login. See `docs/agents/issue-tracker.md`.

### Triage labels

The five triage roles map to the same named labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. Factory labels such as `needs-human` and `agent:*` are separate. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` and `docs/adr/`, created when needed. See `docs/agents/domain.md`.

## CI

CI defaults to hosted Ubuntu; the dedicated macOS CI runner executes Seatbelt tests when selected. Runner changes and enablement gates: see `docs/ci-runner.md`. A husky `pre-push` hook runs `npm test` on every push, so run `npm run setup` once per checkout to install it. Bypassing it (`--no-verify`) is not allowed; see `CODING_STANDARDS.md`.
