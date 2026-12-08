# 0018: A repository variable chooses the forwarder's runner

Status: accepted 2026-12-06 (operator, [#932](https://github.com/relomy/software_factory/issues/932)). Amends [ADR 0009](0009-github-requests-operations-coordinator-decides.md) and [ADR 0016](0016-factory-runs-execute-as-the-factory-user.md).

## Context

The account is out of free GitHub-hosted minutes. Public repositories aren't billed for them, so only private repositories are affected. Their forwarders (see [GLOSSARY.md](../../GLOSSARY.md)) ran on `ubuntu-latest`.

The forwarder holds a secret, `FACTORY_DISPATCH_TOKEN`. Two decisions assumed that jobs on the CI runner hold no such thing:

- ADR 0016: the CI runner's account, `cirunner`, is credential-free.
- `factory_ops` [ADR 0002](https://github.com/relomy/factory_ops/blob/80b19a5/docs/adr/0002-pull-request-checks-may-run-on-the-self-hosted-runner.md), which let pull request checks run on the Mac: "Adding a secret to a workflow that runs on pull requests reopens this decision." The forwarder runs on `pull_request_target`, so this reopens it.

## Decision

- The forwarder template's runner is `${{ fromJSON(vars.FACTORY_FORWARDER_RUNS_ON || '["ubuntu-latest"]') }}`. The variable holds a JSON list of runner labels, set per repository. Unset means hosted.
- Only `factory_ops` sets it, to `["self-hosted","macOS","ARM64","factory-ops-ci"]`, its CI runner. Set it only after that runner is registered.
- The template names no self-hosted label and reads no `CI_RUNNER_MODE`. Every copy stays identical, including `software_factory`'s own, and a public repository's workflows still name no runner ([spec](https://github.com/relomy/factory_ops/issues/93), guard 1).
- The variable can't reach the Mac on a public repository, because the same spec requires that no self-hosted runner is registered there.

### The trust tradeoff

The dispatch token is a fine-grained token for `relomy/factory_ops` only, with Actions read and write. While a forwarder job runs, it is present in the shared `cirunner` account, where processes of the same user can read it. In practice that means CI jobs from the private repositories `factory_ops`, `software_factory` and `capture_workflow`. On 2026-12-06 the operator accepted this tradeoff in the planning discussion for [factory_ops#100](https://github.com/relomy/factory_ops/issues/100). The worst case considered is that someone starts or reruns `factory_ops` workflows. Recovery is to revoke and rotate the token.

It is the one exception to a credential-free `cirunner`: the secret is passed to the job at run time, nothing provisions it onto the account, and the model logins and App key stay with the factory user.

### What keeps pull request content out of the forwarder job

Checked in the template `scripts/onboard/factory-dispatch.yml` at `software_factory@4500bc93` and in the copy <!-- docs-paths: ignore-next-line -->
`.github/workflows/factory-dispatch.yml` at `factory_ops@80b19a5`:

- It runs only on `issues` `labeled` and `pull_request_target` `labeled`. For a pull request, the default branch's copy of the workflow runs, so the pull request can't change the job or its `runs-on`.
- The job `if` requires that the sender is the repository owner and, for a pull request, that the head is in the same repository.
- It has no checkout and runs no pull request code. Its one step is `actions/github-script`, pinned to a full commit SHA, whose script interpolates no issue or pull request text.
- `permissions: {}` leaves `GITHUB_TOKEN` with nothing.

These protect what the forwarder runs, not the account it runs in.

## Considered options

- **A hosted runner with an Actions spending limit above $0.** Declined by the operator.
- **Wait for the free minutes to reset.** Declined by the operator.
- **The factory user's runner.** Declined: worse, because that account holds the model logins and the App key.
- **`CI_RUNNER_MODE` with a shared `repo-ci` runner label.** Dropped: every copy of the template, including a public repository's, would name a self-hosted label and read `CI_RUNNER_MODE`, and a recopy would move any repository that already runs CI on the Mac.

## Consequences

- The runner choice is a repository setting, so it doesn't show in diffs or review, and onboarding compares only the workflow file. Anyone who can set variables can point a forwarder at another registered runner, including the factory user's `software-factory` on `factory_ops`.
- Actions read and write covers more than starting and rerunning: it also lets the holder cancel and disable workflows and delete run logs (assumption from GitHub's permission model; not tested). The token can't push or apply labels, and the receiver admits a request only from `main`, from the owner, with the request label last added by the operator.
- The token has one value in every served repository ([docs/ci.md](../ci.md#dispatch-token), Dispatch token), so a capture on `cirunner` exposes the same token the others hold, and rotation re-sets it everywhere.
- `cirunner` is persistent and shared, and is not a security boundary ([docs/ci.md](../ci.md#runner-selection), Runner selection). A CI job can leave processes or files that a later forwarder job meets (see [#360](https://github.com/relomy/software_factory/issues/360)). That the three repositories' CI runners all run as `cirunner` is as documented, not re-checked on the host.
- A request from `factory_ops` waits behind its CI, and isn't forwarded while the Mac or runner is down.
- A private repository that doesn't set the variable still needs hosted minutes to forward.
- `factory_ops` ADR 0002's decision stands with this one secret added; its other terms are unchanged.

## Revisit triggers

Revisit this decision:

- before `factory_ops` becomes public or gains another writer;
- before another repository sets the variable;
- before the forwarder gains a checkout, a `GITHUB_TOKEN` permission or a further secret;
- before the dispatch token gains access;
- when private repositories have hosted minutes again.

## Amending note 2026-12-08 (`mystop_notifier`)

This is the "another repository sets the variable" trigger above. GitHub-hosted Actions are blocked for the account by a billing problem, so private repositories can't forward on `ubuntu-latest`. The operator set `FACTORY_FORWARDER_RUNS_ON` on `relomy/mystop_notifier` to `["self-hosted","macOS","ARM64","mystop-notifier-ci"]`.

### Decision

"Only `factory_ops` sets it" now reads: `factory_ops` and `mystop_notifier` may set it, each to its own CI runner's repository-scoped label. No repository sets another repository's label, and none sets the factory user's `software-factory`.

### Conditions

Checked on 2026-12-08 against `relomy/mystop_notifier`, not assumed:

- The repository is private, with `relomy` as its only collaborator.
- Workflows from fork pull requests are off (`run_workflows_from_fork_pull_requests: false`), and the default `GITHUB_TOKEN` is read-only.
- The runner `mystop-notifier-ci` is registered to that repository only and online, one runner for the repository, as `cirunner` per `factory_ops` ADR 0003 ([one `cirunner` account hosts a runner per repository](https://github.com/relomy/factory_ops/blob/main/docs/adr/0003-one-cirunner-account-hosts-a-runner-per-repository.md)). It is the Mac's `cirunner` account, so the "not a security boundary" consequence above applies unchanged.
- Its `factory-dispatch.yml` is byte-identical to `scripts/onboard/factory-dispatch.yml`, so the protections under "What keeps pull request content out of the forwarder job" hold.

If any of these stops being true, delete the variable.

### The secret

`factory_ops` ADR 0002's "no repository secrets" covers jobs that run pull request code, and this decision keeps that true: the CI job in `mystop_notifier` still gets none. `FACTORY_DISPATCH_TOKEN` is reachable only by the forwarder job. That job runs no pull request or issue content (no checkout, no interpolation, `permissions: {}`), starts only when the repository owner applies `agent:implement`, `agent:explore` or `agent:review` (the last only on a same-repository pull request), and runs the default branch's copy of the workflow. The token's power is unchanged: Actions read and write on `relomy/factory_ops` only, and the receiver still admits only requests that pass its own checks. The residual exposure is the one this ADR already accepted: while that job runs, the token sits in the shared `cirunner` account, where a concurrent CI job of the same user could read it. `mystop_notifier`'s CI already runs as `cirunner` (`CI_RUNNER_MODE=self-hosted`) and runs pull request code, written by the sole collaborator. So the set of CI code that can see the token doesn't grow: the account already ran that code. The token now also reaches the account through a second repository's forwarder. The operator set the variable on 2026-12-08, accepting this tradeoff for the second repository.

### Revisit

Before a third repository sets the variable, replace the list of repositories with one rule: any private repository whose runner is registered to it alone, with the conditions above, may set it to that runner's label. Revisit the rest as the triggers above say, and also if `mystop_notifier` gains a collaborator or a workflow that uses a secret.
