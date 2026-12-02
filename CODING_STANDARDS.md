# Coding standards

Reviewers flag each violation below. Implementers satisfy them before opening a PR.

## Design

Vocabulary: `codebase-design` skill (module, interface, seam, adapter, depth, leverage, locality). Source: https://github.com/relomy/software_factory/issues/16 (operator, 2026-11-10).

- Flag a shallow module: an interface about as large as the behaviour it hides. Prefer a small interface hiding substantial behaviour.
- Flag a module that fails the deletion test: deleting it would not concentrate complexity elsewhere.
- Flag a seam with one adapter (hypothetical). Two adapters make a real seam.
- Flag a module that creates its own dependency (`gh`, `git`, Sandcastle). Dependencies are accepted, not created inside.
- Flag a test that reaches past the module's interface.
- Replace, don't layer. Flag unused compatibility code, and removed behaviour whose code or tests remain.

## Splitting files

Split a file past the 300-line limit along module seams. Each new file is a deep module; name it for its responsibility, never by position.

- Keep behaviour unchanged: a split is a move plus import updates, with no behaviour change in the same commit.
- Prove every split or move with `node scripts/test-inventory.ts` (usage: `--help`). The pass condition is `RESULT: PASS`; put the output, or the `--summary` output, in the PR.
- A pure move adds `--no-advisory`, so any advisory fails it. A typed extraction adds `--strip-types` and may end `PASS (N advisory)`: the PR body justifies each advisory, and a reviewer reads every `erased non-null assertion` and `erased satisfies` line.
- Move a module's tests with it, and split large test files by module or behaviour. Split documentation by topic and link the parts.

## Process, tests and boundaries

- Flag any workaround: `--no-verify`, skipped or disabled checks, one-off hacks around an established process. Fix the deviation first. Source: https://github.com/relomy/software_factory/pull/17.
- Flag a conversion to TypeScript that rides inside a feature PR; a needed conversion lands as its own PR first.
- Write commit and PR-title subjects as `type(scope): lowercase imperative summary`, optional ` (#N)` suffix.
- Flag a behaviour change without a test written first.
- Lint, typecheck and prettier settings come from `ts-standard` at tag `v0.3.0` (`github:relomy/ts-standard`); its README holds the rules and adoption guidance. `.oxlintrc.json` keeps `eslint/max-lines` and the five typed `no-unsafe-*` rules locally, because the ratchet reads that raw file and does not follow `extends`. Flag a change that moves them into the shared config or weakens them.
- Flag a unit test that uses temporary state other than temporary git repos and fixture runners at the coordinator seam.
- Flag a unit test that touches the network or a real model.
- Flag custom factory machinery where a native Sandcastle mechanism exists (templates, native prompt files, env and sandbox options), and a deviation from the upstream templates not recorded in `coordinator/prompts/README.md`.
- Flag issue, PR or comment text reaching shell expansion, or a Sandcastle `!` block that interpolates it. Pass it only as prompt arguments. Source: https://github.com/relomy/software_factory/issues/3 (story 16).
- Flag a GitHub credential inside the model sandbox. GitHub reads and writes happen host-side in the coordinator.
- Flag a factory write that skips the writer rule, or a run that omits the writer identity from its record. Rule: `docs/coordinator/writer-identity.md`. Source: https://github.com/relomy/software_factory/pull/13.

## Enforced by tooling

A failing check blocks the commit or CI, so reviewers skip these.

- Commit subject shape: `scripts/check-commit-subject.sh`. Formatting: `npm run format:check`. Moved paths in docs: `npm run docs:paths`.
- Test portability, Node APIs for platform-dependent test commands: `scripts/test-portability.mjs`.
- Grab-bag filenames (`utils`, `helpers`) and tests that read `.env` or `.husky/_`, or use `GITHUB_HEAD_REF`, so they fail in a clean `npm ci --ignore-scripts` checkout: `scripts/standards-rules.ts`. <!-- docs-paths: ignore-next-line -->
- A split folder's modules are private to its parent file and the parent's tests (#504): `npm run boundaries`, `scripts/dependency-cruiser.config.ts`.
- The 300-line limit and every `any` value: the ratchet, `scripts/ratchet-cli.ts`. A move that forces `any` follows [docs/ratchet-rollout.md](docs/ratchet-rollout.md#type-aware-rules).
