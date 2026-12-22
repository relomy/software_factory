# Forwarder

A source repository forwards its request labels with one workflow, <!-- docs-paths: ignore-next-line -->
`.github/workflows/factory-dispatch.yml`, a copy of the canonical template
`scripts/onboard/factory-dispatch.yml`. Onboarding adds it by pull request, and
`--check` flags a copy that differs from the template. A test fails if this
description and the template disagree.

| Event                 | Label                 | `operation`     |
| --------------------- | --------------------- | --------------- |
| `issues`              | `agent:implement`     | `implement`     |
| `issues`              | `agent:explore`       | `explore`       |
| `pull_request_target` | `agent:review`        | `review`        |
| `pull_request_target` | `agent:update-branch` | `update-branch` |

Each event is of the `labeled` type, and a label on an issue that is a pull
request is not forwarded. The forwarder runs only when the sender is the
repository owner, and for `pull_request_target` only from a same-repository head:
GitHub gives fork pull requests no secrets, and the forwarder never checks out
or runs pull request code. It has no `GITHUB_TOKEN` permissions. It dispatches
`factory.yml` on `main` in `relomy/factory_ops` with the
`FACTORY_DISPATCH_TOKEN` secret and the inputs above: `target_repo` is the
repository it runs in, read from the workflow
context, so the template names no repository.

The forwarder uses `pull_request_target` so that a label on a conflicted pull
request still forwards: GitHub does not run `pull_request` workflows on a pull
request with a merge conflict. It is safe on this trigger: it checks out
nothing, has no `GITHUB_TOKEN` permissions, forwards only when the sender is
the repository owner and only from a same-repository head, and
`pull_request_target` runs the default branch's copy of the workflow.

In a public repository, GitHub blocks `pull_request_target` by default since
2026-12-02 (private and internal repositories are unaffected). A public source
repository therefore needs a repository Actions policy that allows
`pull_request_target` (and `issues`) for `factory-dispatch.yml`. The policy
must be active, not disabled or in evaluate mode. <!-- docs-paths: ignore-next-line -->
Scope the policy's workflow path to `.github/workflows/factory-dispatch.yml` alone:
a policy whose path is `~ALL` restricts every workflow, so one that allows only
the forwarder's events blocks the repository's other workflows, such as CI on
`push`. The policy should not restrict actors. If it does, it must list both
the owner and `relomy-factory[bot]`, because App-sent label events otherwise
fail (ADR 0013, item 8). Onboarding checks this, and in fix mode creates the policy (through the operator's `gh`, never the App) when a public repository has none for the forwarder; it never changes an existing one.

The repository variable `FACTORY_FORWARDER_RUNS_ON` chooses the forwarder's
runner ([ADR 0018](adr/0018-a-repository-variable-chooses-the-forwarders-runner.md)). Its value must be a JSON list of runner labels, such as
`["ubuntu-latest"]`. Unset means that GitHub-hosted default. To go back to
hosted, delete the variable
(`gh variable delete FACTORY_FORWARDER_RUNS_ON -R <owner/repo>`); don't set it
to blank or whitespace.

- This repository leaves it unset, so its request labels run on the hosted
  default.
- **Order:** set the variable only after the runner it names is registered to
  that repository. Otherwise forwarder jobs sit queued and nothing is forwarded.
- A public repository has no self-hosted runner registered
  ([relomy/factory_ops#93](https://github.com/relomy/factory_ops/issues/93)), so
  leave the variable unset there.
- The runner choice is a repository setting and doesn't show in diffs.
  `gh variable list -R <owner/repo>` shows it.
