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

## Amending note 2026-12-08 ([#948](https://github.com/relomy/software_factory/pull/948))

"Only `factory_ops` sets it" fell behind practice. GitHub-hosted Actions are blocked for the account by a billing problem, so a private served repository can forward only on the Mac. `capture_workflow` set the variable on 2026-12-07 and `mystop_notifier` on 2026-12-08, and nothing recorded either. The amending notes on ADR 0009 and ADR 0016, and `docs/ci.md`, already describe the variable as any private repository's. This note makes ADR 0018 match.

### Decision

The Decision's second bullet now reads: any private served repository that meets the conditions below may set the variable, to the label of its own CI runner. No repository names another repository's runner or the factory user's `software-factory`. `factory_ops` hosts both `factory-ops-ci` and `software-factory`, so "its own CI runner" means the one runner the variable names, not every runner on the repository.

### Conditions

If any of these stops being true for a repository, delete its variable. Nothing checks them automatically: onboarding compares only the workflow file.

- The repository is private, with `relomy` as its only collaborator.
- Workflows from fork pull requests are off, and the default `GITHUB_TOKEN` is read-only.
- The runner the variable names is that repository's CI runner, registered to it only, and runs as `cirunner` ([`factory_ops` ADR 0003](https://github.com/relomy/factory_ops/blob/4ea29bc/docs/adr/0003-one-cirunner-account-hosts-a-runner-per-repository.md)).
- Its `factory-dispatch.yml` is byte-identical to `scripts/onboard/factory-dispatch.yml`, so the protections under "What keeps pull request content out of the forwarder job" hold.

On 2026-12-08, through the GitHub API, all three repositories that set the variable met the first, second and fourth conditions, and each named runner was online and registered to its repository:

| Repository         | Variable names        | Set        |
| ------------------ | --------------------- | ---------- |
| `factory_ops`      | `factory-ops-ci`      | 2026-12-07 |
| `capture_workflow` | `capture-workflow-ci` | 2026-12-07 |
| `mystop_notifier`  | `mystop-notifier-ci`  | 2026-12-08 |

That each runner runs as `cirunner` is as documented, not re-checked on the host.

### Exposure

The trust tradeoff's list of CI jobs that share `cirunner` with the token now includes `mystop_notifier`'s. The risk is the one already accepted there, not a new kind: each repository's CI already ran as `cirunner`, so the forwarders add more moments when the token sits in the account, not more code that can read it. `factory_ops` ADR 0002 still holds for jobs that run pull request code: no CI job gets a secret, and only the forwarder job can reach `FACTORY_DISPATCH_TOKEN`.

### Revisit

The trigger "before another repository sets the variable" now reads: before a repository that doesn't meet the conditions sets it. The other triggers stand.

## Amending note 2026-12-08 ([#903](https://github.com/relomy/software_factory/issues/903))

`software_factory` is to forward its own requests like any served repository. It is private and GitHub-hosted Actions are blocked for the account, so the operator decided on 2026-12-08 that it sets the variable to `["self-hosted","macOS","ARM64","software-factory-ci"]`, as the rule in the note above allows. It must be set before the forwarder merges, because a job queued with the hosted default does not start. The operator set it at 22:23 UTC that day.

Checked through the GitHub API on 2026-12-08: the repository is private with `relomy` as its only collaborator, fork pull request workflows are off, the default `GITHUB_TOKEN` is read-only, and `software-factory-ci` is online and registered to it. That the runner runs as `cirunner` is as documented, not re-checked on the host. The byte-identical condition applies once the forwarder is added.

- **Two runners.** The operator's old runner, labelled `software-factory`, is also registered to this repository until the move's cleanup ([ADR 0016](0016-factory-runs-execute-as-the-factory-user.md)). As for `factory_ops`, "its own CI runner" means the one the variable names. It never names `software-factory`.
- **Exposure.** Unchanged: the trust tradeoff already lists `software_factory`'s CI jobs among those that share `cirunner` with the token.
- **Queueing.** A request from `software_factory` waits behind its CI, and isn't forwarded while the Mac or runner is down.
- **Going public.** Delete the variable before the repository becomes public ([#907](https://github.com/relomy/software_factory/issues/907)); it then fails the first condition.

Update 2026-12-16 ([#907](https://github.com/relomy/software_factory/issues/907)): the repository is public, the `software-factory-ci` runner was deregistered, and the variable was deleted. The forwarder runs on the hosted default, `ubuntu-latest`, so the Queueing and Exposure bullets above no longer apply here. A public repository has no self-hosted runner and leaves the variable unset ([docs/ci.md](../ci.md#runners)).
