# Software Factory

Coordinates implementation, review, readiness and explore runs against a target repository's issues. Each run uses Sandcastle with Seatbelt and Codex on macOS, and publishes through `gh` host-side. Humans keep merge and deploy control.

Status: `run --task`, `run --issue`, `run --review-pr`, `readiness` and `explore` work live from `coordinator/cli.mjs`. Label triggers (`agent:*`), polling, merge and deploy are not wired.

## Quick start

`npm run setup` once per checkout, then `npm test`. `npm run acceptance` runs the full local gate. Scripts live in `package.json`; commands and flags in `coordinator/README.md`.

## Where to look

| Doc                                                                              | Read it when                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md)                                     | Learning how a run flows, before touching the coordinator |
| [coordinator/README.md](coordinator/README.md)                                   | Running a command or recovering a run                     |
| [docs/coordinator/target-repos.md](docs/coordinator/target-repos.md)             | Configuring `.factory.json` for a target repository       |
| [docs/coordinator/run-lifecycle.md](docs/coordinator/run-lifecycle.md)           | Changing end statuses, correction or publication          |
| [docs/coordinator/sandbox-boundaries.md](docs/coordinator/sandbox-boundaries.md) | Changing mounts, guards or sandbox env                    |
| [docs/coordinator/readiness.md](docs/coordinator/readiness.md)                   | Working on readiness assessment or answers                |
| [docs/coordinator/explore.md](docs/coordinator/explore.md)                       | Working on Explore runs                                   |
| [GLOSSARY.md](GLOSSARY.md)                                                       | Naming things or reading run vocabulary                   |
| [docs/adr/](docs/adr/)                                                           | Changing a recorded decision                              |
| [CODING_STANDARDS.md](CODING_STANDARDS.md)                                       | Implementing or reviewing                                 |
| [docs/ci.md](docs/ci.md)                                                         | Touching workflows or the Mac runner                      |
| [docs/agents/](docs/agents/)                                                     | Tracker use, writer identity, triage labels               |
| [coordinator/prompts/README.md](coordinator/prompts/README.md)                   | Editing prompts                                           |

## Layout

- `coordinator/`: the CLI, engine, adapters and their tests; `prompts/` holds the runtime prompts.
- `scripts/`: CI helpers, the commit-subject hook and the one-time `create-factory-account.sh` macOS account setup.
- `docs/`: documentation indexed above.
- `.github/workflows/`: CI and Mac runner workflows.
- `spikes/`: local experiment scripts, still used by `luna-fixture-smoke.yml`.

Credentials and runtime state stay outside Git. Supplementary evidence may live in `~/.agents/wiki/software_factory/attachments/`; durable conclusions belong here.
