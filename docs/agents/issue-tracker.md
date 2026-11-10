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

Decision (operator, 2026-11-09): issue #1 (scoped credential provisioning) is deferred. Production factory writers (issue report, draft PR, review comment, ready transition, branch push) use an explicitly supplied scoped credential when one is given (`FACTORY_WRITER_TOKEN`), and otherwise fall back to the operator's current `gh` identity (and ambient git credentials for push). The fallback is never silent: the writer identity (`explicit-credential` or `gh-fallback`, plus the `gh` login when resolvable) is recorded in the run state and in the ended-run report. Low-level writer factories still fail closed without a credential unless the caller explicitly opts into the fallback. A GitHub App is the preferred eventual identity; a dedicated fine-grained PAT may be used as an interim option. Do not create credentials, accounts, or Apps as part of repo setup. Record the credential mechanism here when it is provisioned, and then remove the fallback.

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says “publish to the issue tracker”

Create a GitHub issue. When a skill says “fetch the relevant ticket,” read it with `gh issue view`.
