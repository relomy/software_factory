# Software Factory

Coordinates implementation, review and explore runs against a source repository's issues. Each run uses Sandcastle with Seatbelt and Codex on macOS, and publishes through `gh` host-side. Humans keep merge and deploy control.

Status: `run --task`, `run --issue`, `run --review-pr` and `explore` work live from `coordinator/cli.ts`. Label triggers (`agent:*`), polling, merge and deploy are not wired.

## Quick start

Put the pinned standalone pnpm on `PATH` ([the pnpm pin](coordinator/README.md#the-pnpm-pin)), run `npm run setup` once per checkout, then `npm test`. `npm run acceptance` runs the full local gate. Scripts live in `package.json`; commands and flags in `coordinator/README.md`.

## Where to look

| Doc                                                                              | Read it when                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [docs/how-a-run-works.md](docs/how-a-run-works.md)                               | Seeing which agents start fresh and which continue        |
| [docs/architecture.md](docs/architecture.md)                                     | Learning how a run flows, before touching the coordinator |
| [coordinator/README.md](coordinator/README.md)                                   | Running a command or recovering a run                     |
| [docs/coordinator/target-repos.md](docs/coordinator/target-repos.md)             | Configuring `.factory.json` for a source repository       |
| [docs/coordinator/run-lifecycle.md](docs/coordinator/run-lifecycle.md)           | Changing end statuses, correction or publication          |
| [docs/coordinator/sandbox-boundaries.md](docs/coordinator/sandbox-boundaries.md) | Changing mounts, guards or sandbox env                    |
| [docs/coordinator/explore.md](docs/coordinator/explore.md)                       | Working on Explore runs                                   |
| [GLOSSARY.md](GLOSSARY.md)                                                       | Naming things or reading run vocabulary                   |
| [docs/adr/](docs/adr/)                                                           | Changing a recorded decision                              |
| [CODING_STANDARDS.md](CODING_STANDARDS.md)                                       | Implementing or reviewing                                 |
| [docs/ci.md](docs/ci.md)                                                         | Touching workflows or the hosted runners                  |
| [docs/ci-macos-seatbelt.md](docs/ci-macos-seatbelt.md)                           | Changing the macOS Seatbelt job                           |
| [docs/forwarded-requests.md](docs/forwarded-requests.md)                         | Changing request labels or what the receiver checks       |
| [docs/forwarder.md](docs/forwarder.md)                                           | Changing the forwarder workflow                           |
| [docs/onboarding.md](docs/onboarding.md)                                         | Onboarding a source repository                            |
| [docs/dispatch-token.md](docs/dispatch-token.md)                                 | Creating or rotating the dispatch token                   |
| [docs/TESTING.md](docs/TESTING.md)                                               | Running or writing tests                                  |
| [docs/local-checks.md](docs/local-checks.md)                                     | Changing a local check (lint, hooks, boundaries)          |
| [docs/move-proof.md](docs/move-proof.md)                                         | Proving a split or move                                   |
| [docs/ts-conversion.md](docs/ts-conversion.md)                                   | Converting a leaf `.mjs` to `.ts`                         |
| [docs/WORKFLOW.md](docs/WORKFLOW.md)                                             | Opening or reviewing a PR                                 |
| [docs/agents/](docs/agents/)                                                     | Tracker, triage labels and domain docs                    |
| [coordinator/prompts/README.md](coordinator/prompts/README.md)                   | Editing prompts                                           |

## Layout

- `coordinator/`: the CLI, engine, adapters and their tests; `prompts/` holds the runtime prompts.
- `scripts/`: CI helpers and the commit-msg hook test.
- `docs/`: documentation indexed above.
- `.github/workflows/`: CI (hosted Linux and macOS), mutation and forwarder workflows.

Credentials and runtime state stay outside Git. Durable conclusions belong in this repository.
