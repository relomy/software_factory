# 0015: Served repositories are opted in by App installation and .factory.json, not a registry

Status: accepted 2026-12-04 (spec [#672](https://github.com/relomy/software_factory/issues/672), implemented in [#719](https://github.com/relomy/software_factory/issues/719)). Builds on [ADR 0009](0009-github-requests-operations-coordinator-decides.md) and [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md).

## Context

[ADR 0009](0009-github-requests-operations-coordinator-decides.md) made GitHub the request surface: labels and `workflow_dispatch` request Implement, Explore and Review, and the coordinator decides. Other repositories forward their request labels to the Factory dispatch workflow. Which repositories could forward which operations was a registry, `scripts/forwarded-repos.ts`, plus a per-repository checkout variable, an operation list and a table in `docs/ci.md` that a test kept in step. Onboarding a repository meant editing the registry, setting a variable and cloning a checkout by hand, and the list was repeated in several places and drifted. <!-- docs-paths: ignore-next-line -->

[ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md) made the `relomy-factory` App installation token the writer identity. Every forwarded request already mints a token for exactly its repository, which fails closed where the App is not installed, and already reads and validates the repository's `.factory.json` from the fetched default branch before consuming the label. Both happen before any GitHub write.

## Decision

- **A served repository is one the App is installed on whose default branch holds a valid `.factory.json`.** It is the glossary's Served repository. There is no other list.
- **Every served repository may request every operation**: Implement and Explore on an issue, Review on a same-repository pull request. A repository opts out by having no `.factory.json`.
- **The gate is the existing checks, with no new per-request call.** The writer's App mint refuses a repository without the installation, and the source checkout's config read refuses one without a valid `.factory.json`. A refusal fails the factory workflow run with a one-line reason in the step summary, such as "relomy-factory is not installed on relomy/x" or "relomy/x has no valid .factory.json at <sha>: ...", and writes nothing to GitHub: no comment, no label change. GitHub's failed-run email is the notification.
- **The request's shape is still checked.** The receiver accepts a well-formed `owner/repo` and one of the three operations, before any checkout or GitHub call. The owner gate (`github.actor == repository_owner`) and the latest-label-actor check are unchanged.
- **Deleted**: the registry, the workflow's registry-resolution step, the per-repository operation lists and checkout variables, and the `docs/ci.md` operation table with its drift test.

## Considered options

- Keep the registry: an explicit list and per-repository operation limits, at the cost of an onboarding step and a list that drifts from the App installations it duplicates.
- A poller or relay that discovers repositories ([#671](https://github.com/relomy/software_factory/issues/671)): removes the forwarder too, but reverses ADR 0009's "no sweep, poller or reconciliation store".

## Consequences

- Implicit opt-in trades per-repository operation limits and an explicit list for one fewer onboarding step and no drifting list. Installing the App on a repository with a valid `.factory.json` is enough to let the owner request any operation there; ADR 0013's advice stands: install the App only on repositories the factory serves.
- Deletion test: the allowlist is replaced by the existing App mint; the operation lists are gone; the writer token-file mode went in [#660](https://github.com/relomy/software_factory/issues/660); the checkout path derives from the repository name (`~/.local/share/software-factory/checkouts/<owner>/<repo>`).
- A refused request leaves its label in place, and the run is red, as for any preparation failure.
- The first request for a repository creates its standard checkout locally before the mint, so a request for a repository the App is not installed on can leave an empty checkout directory behind. It holds no credential and is reused if the repository is later served.

## Amending note 2026-12-06 ([#900](https://github.com/relomy/software_factory/issues/900))

The receiver, the `factory.yml` workflow that served repositories forward to, is moving from this repository to the private `factory_ops` ([spec](https://github.com/relomy/factory_ops/issues/93)). The move is staged: forwarders are retargeted one repository at a time, and each still reaches the workflow here until its turn. `software_factory` gets a forwarder of its own and is then reached through it like any other served repository. The receiver in `factory_ops` has no source repository of its own, so it refuses a request with no `target_repo`. Which repositories are served, and the gate that decides it, are unchanged.
