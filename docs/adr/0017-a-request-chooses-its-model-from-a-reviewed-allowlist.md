# 0017: A request chooses its model only from a reviewed allowlist the coordinator holds

Status: accepted 2026-12-06 (request [#300](https://github.com/relomy/software_factory/issues/300), spec [#909](https://github.com/relomy/software_factory/issues/909), implemented in [#910](https://github.com/relomy/software_factory/issues/910), [#911](https://github.com/relomy/software_factory/issues/911) and [#912](https://github.com/relomy/software_factory/issues/912)). Revisit if the factory gains another operator, a model catalog served from outside the repository, or a provider whose model names cannot be pinned.

## Context

The workflow picked the model in shell (`case` in `factory.yml`), and the coordinator README said "there is no model catalog, model default or fallback". The operator wants a request to choose its model ([#891](https://github.com/relomy/software_factory/issues/891) needs Sonnet for architecture review and must not ship on Luna). A model choice selects which subscription credential is used and what it costs, and request text is written by people and by factory_ops, so it cannot be allowed to name any model. [ADR 0009](0009-github-requests-operations-coordinator-decides.md) keeps the workflow to transport and display.

## Decision

- An Implement or Explore request carries its choice as a ``Model: `provider/model` `` entry in the request issue's visible provenance footer, the body's last non-blank line (see [GLOSSARY.md](../../GLOSSARY.md)). A label and a dispatch input were rejected: factory_ops can write the footer, a person can type it, and one footer reader (`coordinator/provenance-footer.ts`) can serve later entries such as the architecture-review prompt variant (#891).
- The coordinator reads it after its trusted-author check, validates it against an allowlist held in a coordinator file (`coordinator/model-allowlist.ts`), and saves the choice as `executionConfig.modelSelection`, with its source, before model work. The workflow does not read the footer or choose a model.
- The allowlist and the per-operation defaults live in that one file and change only by reviewed commit. Entries are exact pinned `provider/model` strings, never aliases: a provider can move an alias such as `sonnet` to a new model without a commit, which would change what requests may run without review.
- A value not on the list is refused before model work, and so is a duplicate or malformed `Model:` entry. There is no fallback. A run with writers comments on the issue with the allowed entries; the comment repeats the rejected value only when it has a plain, bounded `provider/model` shape.
- With no entry, each operation runs on its default from the same file. Explicit CLI `--provider` and `--model` flags win and skip the allowlist: it limits only what request text chooses.
- The footer is read once at run start and saved. Recovery reuses the saved selection and ignores later edits to the issue body; a retry is a new run ([ADR 0010](0010-a-retry-is-a-new-run-of-the-same-task.md)) and reads the footer afresh.

## Considered options

- **Allowlist in the workflow.** Rejected: it would make the workflow read request text and decide, against ADR 0009.
- **Fall back to the default on an unlisted value.** Rejected: a typo should not silently run another model, and it would hide what ran.
- **Aliases such as `claude/sonnet`.** Rejected for the reason above.
- **A label or dispatch input.** Rejected as above; neither carries a provider and model pair without a second mapping to maintain.

## Consequences

- The README rule "no model catalog, model default or fallback" no longer holds for request-chosen and default models; the refusal is not a fallback. The workflow's `case` no longer sets a provider or model, and the workflow passes the Codex home and, when `FACTORY_CLAUDE_TOKEN_FILE` is set, the Claude token file, for the coordinator to use the one it needs.
- A footer a person types counts the same as one factory_ops writes, because both pass the trusted-author check. The allowlist, not the footer's author, is what limits cost.
- Adding a model is a reviewed commit. The list holds Codex and Claude entries; Claude was verified on the factory runner in [#892](https://github.com/relomy/software_factory/issues/892).
- `review --pr` reads no footer and keeps its own operation default; whether it inherits the source issue's selection is a separate decision.

## Amending note 2026-12-12 ([#915](https://github.com/relomy/software_factory/issues/915))

Review's default stays `claude/claude-sonnet-5-5`, because the maintainer judges Sonnet a stronger reviewer than Terra. A cross-family default for `review --pr` (`codex/gpt-6.1-terra`) was considered and rejected. `review --pr` reads no footer and inherits neither the implement run's selection nor the source issue's footer, since a hand-opened PR has neither. The in-run review phase of an implement run uses the implement run's model.

By maintainer decision the same day, `explore`'s default also moves to `claude/claude-sonnet-5-5`, so all three operations default to Sonnet. An `implement` or `explore` footer can still select any allowlisted model.

## Amending note 2026-12-22 ([#1356](https://github.com/relomy/software_factory/issues/1356))

`update-branch` gains a default for its conflict phase, set to `claude/claude-sonnet-5-5` like the others (owner decision, 2026-12-22). `--provider` and `--model` override it; it reads no footer, since a pull request has none. The defaults in `DEFAULT_MODELS` are now:

| Operation       | Default                    |
| --------------- | -------------------------- |
| `implement`     | `claude/claude-sonnet-5-5` |
| `explore`       | `claude/claude-sonnet-5-5` |
| `review`        | `claude/claude-sonnet-5-5` |
| `update-branch` | `claude/claude-sonnet-5-5` |

## Amending note 2026-12-30

`claude/claude-sonnet-5-6` joins the allowlist and becomes the default of all four operations (owner decision, 2026-12-30). `claude/claude-sonnet-5-5` stays allowlisted, because the host's scheduled Explore jobs name it and would be refused without it. The defaults in `DEFAULT_MODELS` are now:

| Operation       | Default                    |
| --------------- | -------------------------- |
| `implement`     | `claude/claude-sonnet-5-6` |
| `explore`       | `claude/claude-sonnet-5-6` |
| `review`        | `claude/claude-sonnet-5-6` |
| `update-branch` | `claude/claude-sonnet-5-6` |

## Amending note 2026-12-30: version bumps

A routine version bump of a default needs no new amending note, because `model-allowlist.ts` and its commit history record it (owner decision, 2026-12-30). A change to the policy, or to which model family an operation uses, still does.
