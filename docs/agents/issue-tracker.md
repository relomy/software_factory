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
- Scoped credential provisioning: issue #1. Create credentials, accounts and Apps outside repo setup.

## Pull requests as a triage surface

**PRs as a request surface: no.** PRs are not triage inputs. The one exception is operational, not triage: the `agent:review` request label on an open factory PR requests a factory review ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md)).

### Review dispositions

After triaging and addressing review findings, the orchestrator posts one PR comment covering every finding: mark each as fixed with its commit SHA, or declined with the reason. Verify the published comment; the review round is complete once it is verified. Use a normal PR comment, not a formal approval or request-changes review from the operator account.

## When a skill says “publish to the issue tracker”

Create a GitHub issue. When a skill says “fetch the relevant ticket,” read it with `gh issue view`.
