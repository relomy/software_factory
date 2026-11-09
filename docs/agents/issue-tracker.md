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

Human operator setup actions may deliberately use the existing `gh` login. Autonomous factory writes require an explicitly supplied, scoped credential and must fail closed when it is absent; they must never silently use a personal `gh` login. Credential provisioning is deferred. A GitHub App is the preferred eventual identity; a dedicated fine-grained PAT may be used as a future interim option. Do not create credentials, accounts, or Apps as part of repo setup. Record the credential mechanism here when it is provisioned.

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says “publish to the issue tracker”

Create a GitHub issue. When a skill says “fetch the relevant ticket,” read it with `gh issue view`.
