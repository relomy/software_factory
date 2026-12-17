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

Keep each file within ts-standard’s 5,000 estimated LLM-token budget; split along a concept, not by size, and name each new file for its responsibility. The PR body classifies each new file as one of:

- **Public module**: other files import it. It passes the Design checks above.
- **Private module**: lives in a folder named for its parent (`coordinator/publication/review-comments.ts` beside `coordinator/publication.ts`) and is imported only by that parent; its tests go through the parent's interface, so a refactor inside the folder cannot break them. A folder is a module's private implementation: it may also be created for a deliberate deep module, not only to split a file for size. Its depth is judged with the parent's interface, so it may be small. <!-- docs-paths: ignore-next-line -->
- Flag a split that changes the parent's exports.
- Flag a public module whose functions take the parent's state as several parameters; make it private or leave the code in place.
- Prefer one deep typed file within the 5,000 estimated LLM-token budget to several shallow modules.
- Keep behaviour unchanged: a split is a move plus import updates, with no behaviour change in the same commit.
- Prove every split or move with `node scripts/test-inventory.ts` (usage: `--help`; rules and examples: [docs/move-proof.md](docs/move-proof.md)). The pass condition is `RESULT: PASS`; put the output, or the `--summary` output, in the PR.
- Prove a move into a file that already exists at the base ref, such as a function moved into its only caller, with `--into-existing` after its `--pair`: `--pair <from>=<into> --symbol <name> --into-existing`. The moved symbols are compared with their counterparts at head, and the rest of the destination with itself at the base ref. The destination may only add the imports the moved code needs and drop its import of the moved symbol. Do not add a `--pair <into>=<into>`.
- A pure move adds `--no-advisory`, so any advisory fails it. A typed extraction adds `--strip-types` and may end `PASS (N advisory)`: the PR body justifies each advisory, and a reviewer reads every `erased non-null assertion` and `erased satisfies` line.
- Back a behaviour-preserving refactor that changes interfaces, which the move proof cannot prove, with three things: characterization tests that land in earlier commits and pass unchanged before and after it, the full test set of the code it changes, and the native Seatbelt tests on the CI host. Prove any part that is a move with `scripts/test-inventory.ts` as above. Source: https://github.com/relomy/software_factory/issues/637 (decision Q2).
- Move a module's tests with it, and split large test files by module or behaviour. Split documentation by topic and link the parts.

## Process, tests and boundaries

- Flag any workaround: `--no-verify`, skipped or disabled checks, one-off hacks around an established process. Fix the deviation first. Source: https://github.com/relomy/software_factory/pull/17.
- Flag a conversion to TypeScript that rides inside a feature PR; a needed conversion lands as its own PR first, following [docs/ts-conversion.md](docs/ts-conversion.md).
- Write commit and PR-title subjects as `type(scope): lowercase imperative summary`, optional ` (#N)` suffix.
- Flag a behaviour change whose PR lacks a pasted red run of its new tests as the **Before** evidence ([docs/TESTING.md](docs/TESTING.md#test-first)).
- Lint, typecheck and oxfmt settings come from `ts-standard` at tag `v0.6.0` (`github:relomy/ts-standard`); its README holds the rules and adoption guidance. `.oxlintrc.json` keeps `ts-standard/max-llm-tokens` and the five typed `no-unsafe-*` rules locally, because the ratchet reads that raw file and does not follow `extends`. Flag a change that moves them into the shared config or weakens them.
- Flag a unit test that uses temporary state other than temporary git repos and fixture runners at the coordinator seam.
- Flag a unit test that touches the network or a real model.
- Flag a reader of a file or format that another program or repository writes (run summary, run record, saved state, another tool's JSON) whose field names and shapes do not come from the writer's source or documented interface. Cite that source beside the reader (file plus commit, or doc section), build its test fixtures from the writer's real output or types, and read only documented fields when the format is a documented interface, such as the run summary in [coordinator/README.md](coordinator/README.md#ended-run-output).
- Flag custom factory machinery where a native Sandcastle mechanism exists (templates, native prompt files, env and sandbox options), and a deviation from the upstream templates not recorded in `coordinator/prompts/README.md`.
- Flag issue, PR or comment text reaching shell expansion, or a Sandcastle `!` block that interpolates it. Pass it only as prompt arguments. Source: https://github.com/relomy/software_factory/issues/3 (story 16).
- Flag a GitHub credential inside the model sandbox. GitHub reads and writes happen host-side in the coordinator.
- Flag a factory write that skips the writer rule, or a run that omits the writer identity from its record. Rule: `docs/coordinator/writer-identity.md`. Source: https://github.com/relomy/software_factory/pull/13.

## Enforced by tooling

A failing check blocks the commit or CI, so reviewers skip these.

- Commit subject shape: `ts-standard-commit-subject` (from `ts-standard`; its README holds the rule), run by `.husky/commit-msg` on commit subjects and by `.github/workflows/ci.yml` on PR titles. Formatting: `npm run format:check`. Moved paths in docs: `npm run docs:paths`.
- Test portability, Node APIs for platform-dependent test commands: `scripts/test-portability.mjs`.
- Grab-bag filenames (`utils`, `helpers`) and tests that read `.env` or `.husky/_`, or use `GITHUB_HEAD_REF`, so they fail in a clean `pnpm install --frozen-lockfile --ignore-scripts` checkout: `scripts/standards-rules.ts`. <!-- docs-paths: ignore-next-line -->
- A split folder's modules are private to its parent file, and tests import the parent (#504, #1057); no `coordinator/` import of `scripts/` outside `scripts/test-support/`, and no production import of a test-only file (#625): `npm run boundaries`, `scripts/dependency-cruiser.config.ts`.
- Import cycles: oxlint `import/no-cycle`, from `ts-standard`, through `npm run lint`.
- Every `any` value: the ratchet, `scripts/ratchet-cli.ts`. The 5,000 estimated LLM-token budget is an ordinary lint error (graduated 2026-12-04). A move that forces `any` follows [docs/ratchet-rollout.md](docs/ratchet-rollout.md#type-aware-rules).
