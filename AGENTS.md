## Agent skills

### Issue tracker

GitHub Issues on this repo's `origin`, via `gh`. Factory tickets live here; autonomous factory writes require an explicitly supplied scoped credential and must not fall back to a personal `gh` login. Human operator setup actions may deliberately use the operator's existing `gh` login. See `docs/agents/issue-tracker.md`.

### Triage labels

The five triage roles map to the same named labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. Factory labels such as `needs-human` and `agent:*` are separate. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` and `docs/adr/`, created when needed. See `docs/agents/domain.md`.
