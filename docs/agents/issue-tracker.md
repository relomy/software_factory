# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for tracker operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`.
- **Close**: explain the outcome in a comment, then close the issue.

Infer the tracker repo from `origin`; verify the target before creating issues. File factory tickets in this repo.

## Writer identity

This section is the single source for writer identity; other docs point here.

- Production factory writers (issue report, draft PR, review comment, ready transition, branch push) use `FACTORY_WRITER_TOKEN` when it is supplied, otherwise the operator's current `gh` login (and ambient git credentials for push).
- The fallback is never silent: the writer identity (`explicit-credential` or `gh-fallback`, plus the `gh` login when resolvable) is recorded in the run state and in the ended-run report.
- Low-level writer factories fail closed without a credential unless the caller explicitly opts into the fallback.
- Human operator setup actions may deliberately use the operator's existing `gh` login.
- Scoped credential provisioning is tracked in issue #1 (deferred, operator decision 2026-11-09). A GitHub App is the preferred eventual identity; a dedicated fine-grained PAT is an acceptable interim. Create credentials, accounts and Apps outside repo setup. When one is provisioned, record the mechanism here and remove the fallback.

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says “publish to the issue tracker”

Create a GitHub issue. When a skill says “fetch the relevant ticket,” read it with `gh issue view`.
