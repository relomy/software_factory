# Coding standards

Reviewers flag each violation below; implementers satisfy them before opening a PR.

## Design

Vocabulary: `codebase-design` skill (module, interface, seam, adapter, depth, leverage, locality).

- Flag a shallow module (an interface about as large as the behaviour it hides) and a module that fails the deletion test (deleting it would not concentrate complexity elsewhere). Prefer a small interface hiding substantial behaviour.
- Flag a seam with one adapter (hypothetical). Two adapters make a real seam.
- Flag a module that creates its own dependency (`gh`, `git`, Sandcastle). Dependencies are accepted, not created inside.
- Flag a test that reaches past the module's interface.
- Replace, don't layer. Flag unused compatibility code, and removed behaviour whose code or tests remain.

## Splitting files

Split along a concept, not by size, and name each new file for its responsibility.

- Classify each new file in the PR body. A **public module** is imported by other files and passes the Design checks. A **private module** sits in a folder named for its parent (`coordinator/publication/review-comments.ts` beside `coordinator/publication.ts`), is imported only by that parent, and is tested through the parent's interface; its depth is judged with the parent's. A folder may also hold a deliberate deep module's implementation, not only a file split for size. <!-- docs-paths: ignore-next-line -->
- Flag a split that changes the parent's exports.
- Flag a public module whose functions take the parent's state as several parameters; make it private or leave the code in place.
- Keep behaviour unchanged: a split is a move plus import updates, with no behaviour change in the same commit. Merges are squash-only, so commit boundaries never reach `main`: the move must be proven pure in review. A separate commit is one way; a `test-inventory` proof of the moved symbol is another (`--advisory-rest`, without `--no-advisory`, when the same file also changes elsewhere).
- Prove every split or move with `node scripts/test-inventory.ts` and paste `RESULT: PASS` (or the `--summary` output) in the PR. A pure move adds `--no-advisory`. A typed extraction adds `--strip-types` and may end `PASS (N advisory)`: the PR body justifies each advisory, and a reviewer reads every `erased non-null assertion` and `erased satisfies` line. Open [docs/move-proof.md](docs/move-proof.md) to write or check a proof, and for a move into a file that already exists (`--into-existing`).
- Back a behaviour-preserving refactor that changes interfaces, which the move proof cannot prove, with three things: characterization tests that land in earlier commits and pass unchanged before and after it, the full test set of the code it changes, and the native Seatbelt tests on the CI host. Prove any part that is a move with `scripts/test-inventory.ts` as above. Source: https://github.com/relomy/software_factory/issues/637 (decision Q2).
- Move a module's tests with it, and split large test files by module or behaviour. Split documentation by topic and link the parts.

## Process, tests and boundaries

- Flag any workaround: `--no-verify`, skipped or disabled checks, one-off hacks around an established process. Fix the deviation first. Source: https://github.com/relomy/software_factory/pull/17.
- Flag a conversion to TypeScript that rides inside a feature PR; a needed conversion lands as its own PR first, following [docs/ts-conversion.md](docs/ts-conversion.md).
- Flag a behaviour change whose PR lacks a pasted red run of its new tests as the **Before** evidence ([docs/TESTING.md](docs/TESTING.md#test-first)). For a wording-only prompt change, a replay takes that place.
- Test what code does with a prompt, not its wording; check wording changes with a replay.
- Lint, typecheck and oxfmt settings come from `ts-standard` at tag `v0.9.0` (`github:relomy/ts-standard`); its README holds the rules and adoption guidance. `.oxlintrc.json` keeps `ts-standard/max-llm-tokens`, the five typed `no-unsafe-*` rules, the three promise rules, `eslint/max-lines-per-function` and `eslint/complexity` (with their test-file override) locally, because the ratchet reads that raw file and does not follow `extends`. Flag a change that moves them into the shared config or weakens them.
- Function size: production functions stay within 200 lines (blank lines and comments not counted) and complexity 40 (`eslint/max-lines-per-function`, `eslint/complexity`, from `ts-standard`; test code is exempt). Files that already break a limit are count rules in the ratchet: their total excess must not grow, and a second function going over fails ([Count rules](docs/ratchet-rollout.md#count-rules)). Split a function by the jobs it does, not by size.
- Add no type assertion (`x as T`, `<T>x`) and no non-null assertion (`x!`), in production or test code. There is no escape hatch: a disable comment does not apply, and no Allowance entry is added or raised ([assertion rules](docs/ratchet-rollout.md#type-and-non-null-assertions)). Narrow (`typeof`, `in`, `instanceof`), write a type guard, parse into a typed result (a test that reads JSON uses `readJson`, `readJsonLines`, `isRecord`, `readRecord` and the path helpers `valueAt`, `recordAt`, `arrayAt`, `stringAt` and `stringsAt` from `scripts/test-support/json-reader.ts`), use `satisfies`, or under `noUncheckedIndexedAccess` iterate without index access (`for…of`, iterators). `as const` is allowed. A split or a `.mjs` to `.ts` conversion removes the assertions it carries.
- Flag a fallback such as `?? ""` that exists only to satisfy the compiler. No check can tell it from a real default.
- Keep unit tests **hermetic**: state stays under the runner's isolated `TMPDIR` and `HOME` (`mkdtemp` is fine), no process outlives its test, and nothing reaches the network or a real model. The fetch guard covers only `fetch`.
- Correct **stale prose** in the same diff: every doc, ADR or comment sentence the change makes false or incomplete. Search for each name the change touches (flag, default, path, command, event field, label) and the entries listed beside it, and reread the header comment of each edited file.
- Flag a reader of a file or format that another program or repository writes (run summary, run record, saved state, another tool's JSON) whose field names and shapes do not come from the writer's source or documented interface. Cite that source beside the reader (file plus commit, or doc section), build its test fixtures from the writer's real output or types, and read only documented fields when the format is a documented interface, such as the run summary in [coordinator/README.md](coordinator/README.md#ended-run-output).
- Flag custom factory machinery where a native Sandcastle mechanism exists (templates, native prompt files, env and sandbox options), and a deviation from the upstream templates not recorded in `coordinator/prompts/README.md`.
- Flag issue, PR or comment text reaching shell expansion, or a Sandcastle `!` block that interpolates it. Pass it only as prompt arguments. Source: https://github.com/relomy/software_factory/issues/3 (story 16).
- Flag a GitHub credential inside the model sandbox. GitHub reads and writes happen host-side in the coordinator.
- Flag a factory write that skips the writer rule, or a run that omits the writer identity from its record. Rule: `docs/coordinator/writer-identity.md`. Source: https://github.com/relomy/software_factory/pull/13.

## Enforced by tooling

A failing check blocks the commit or CI, so reviewers skip these.

- Commit and PR-title subjects, `type(scope): lowercase imperative summary` with an optional ` (#N)` suffix: `ts-standard-commit-subject` (from `ts-standard`; its README holds the rule), run by `.husky/commit-msg` on commit subjects and by `.github/workflows/pr-text.yml` on PR titles. Formatting: `npm run format:check`. Moved paths in docs: `npm run docs:paths`.
- Test portability, Node APIs for platform-dependent test commands: `scripts/test-portability.ts`.
- `.pathname` on a URL built from `import.meta.url`, which stays percent-encoded (use `fileURLToPath`): `scripts/standards-rules.ts`.
- Grab-bag filenames (`utils`, `helpers`) and tests that read `.env` or `.husky/_`, or use `GITHUB_HEAD_REF`, so they fail in a clean `pnpm install --frozen-lockfile --ignore-scripts` checkout: `scripts/standards-rules.ts`. <!-- docs-paths: ignore-next-line -->
- A split folder's modules are private to its parent file, and tests import the parent (#504, #1057); no `coordinator/` import of `scripts/` outside `scripts/test-support/`, and no production import of a test-only file (#625): `npm run boundaries`, `scripts/dependency-cruiser.config.ts`.
- Import cycles: oxlint `import/no-cycle`, from `ts-standard`, through `npm run lint`.
- New type assertions and non-null assertions, disabled or not: the ratchet, `scripts/ratchet-cli.ts`.
- Unhandled or misused promises, and `await` of a non-promise: the three rules in [docs/local-checks.md](docs/local-checks.md#lint-and-typecheck), through `npm run lint`.
- Every `any` value: the ratchet, `scripts/ratchet-cli.ts`. A move that forces `any` follows [docs/ratchet-rollout.md](docs/ratchet-rollout.md#type-aware-rules).
