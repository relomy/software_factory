# Coding standards

Reviewers flag each violation below. Implementers satisfy them before opening a PR.

## Design

Vocabulary: `codebase-design` skill (module, interface, seam, adapter, depth, leverage, locality). Source: https://github.com/relomy/software_factory/issues/16 (operator, 2026-11-10).

- Flag a shallow module: an interface about as large as the behaviour it hides. Prefer a small interface hiding substantial behaviour.
- Flag a module that fails the deletion test: deleting it would not concentrate complexity elsewhere.
- Flag a seam with one adapter (hypothetical). Two adapters make a real seam.
- Flag a module that creates its own dependency (`gh`, `git`, Sandcastle). Dependencies are accepted, not created inside.
- Flag a test that reaches past the module's interface.
- Flag an alias that hides `any` (a type derived from `JSON.parse`). When a move forces `any`, write the keyword with `// oxlint-disable-next-line typescript/no-explicit-any -- <reason>, until <ticket>`; the type-aware `no-unsafe-*` rules count every `any` value through the ratchet.
- Replace, don't layer. Flag unused compatibility code, and removed behaviour whose code or tests remain.

## Splitting files

When a file exceeds the 300-line limit, including blank and comment lines and tests, split it along module seams. Each new file should be a deep module: a small interface hides substantial behaviour from callers. Never split by position or create grab-bag `utils` or `helpers` files; name files for their responsibility.

- Keep behaviour unchanged: a split is a move plus import updates, with no behaviour change in the same commit.
- Prove a move with `node scripts/test-inventory.ts --base origin/main --pair <base path>=<head path> [--symbol <name> | --test <title> | --block "<function>: <first> .. <last>"]... [more --pair groups] [test paths]`: an ordered, two-sided comparison of each explicitly paired file that reports a reordered, removed, added or edited statement, string or import specifier, a dropped `export` and a lost, renamed, skipped or added test. Only whitespace outside literals, an added `export` and added imports are tolerated, and they are listed. For a `--block` pair the tolerances are the extracted function's signature, a destructuring of its parameters and a final `return` of plain names (`[added extraction code]`), the one statement that calls it in the source function (`[added call site]`), and each declared `--rename <from>=<to>` (`[applied rename]`, with its count, one advisory each); every other difference fails, with or without `--strip-types`. One base file may pair with several head files by symbol or test title, and the rest of the base file is compared with the same path at head. Put its output in the PR. `--pure-move <old and new test paths>` without pairs compares the scoped files as one pair.
- Prove a typed extraction (a new `.ts` module copied from an untyped `.mjs` file) with `--strip-types` added to the same command: it strips the types of each `.ts` base and head before the comparison. Put its report in the PR. A `type strip error` (enum, parameter property) fails the run: use erasable syntax. Runtime differences after stripping are advisory and do not fail the run (the final line reads `RESULT: PASS (N advisory)`), but the PR body justifies each one, and a reviewer reads every `erased non-null assertion` and `erased satisfies` line, because `!` and `satisfies` erase silently and can hide a weaker static contract.
- Keep tests with the module they test. When extracting a module, move its tests to that module's test file; split large test files by module or behaviour, never by position.
- Run `npm run docs:paths` after moving code or renaming files; it does not check symbols or bare filenames.
- Split documentation by topic and link the parts.

## Process

Source: https://github.com/relomy/software_factory/pull/17.

- Flag any workaround: `--no-verify`, skipped or disabled checks, one-off hacks around an established process. Fix the deviation first.
- Flag a conversion to TypeScript that rides inside a feature PR; a needed conversion lands as its own PR first.
- Flag unformatted files. CI runs `npm run format:check` on the whole tree; the commit-time lint-staged hook also formats staged Markdown.

## Commit subjects

Source: operator commit style, derived from `capture_workflow` history (2026-11-10). A husky `commit-msg` hook runs `scripts/check-commit-subject.sh`; run `npm run setup` to install it.

- Flag a subject not shaped `type(scope): lowercase imperative summary`, with an optional ` (#N)` suffix. Types: `feat`, `fix`, `test`, `docs`, `refactor`, `chore`, `ci`. The scope is optional and any short name (`coordinator`, `prompts`, `docs`, `ci`). No trailing period.
- Merge, revert and autosquash (`fixup!`, `squash!`, `amend!`) subjects pass the hook.

Examples:

```
feat(coordinator): map end status to exit code (#26)
docs: add CODING_STANDARDS.md and point AGENTS.md at it (#21)
chore(ci): drop stale sandcastle workspace
```

## Sandcastle

- Flag custom factory machinery where a native Sandcastle mechanism exists (templates, native prompt files, env and sandbox options).
- Flag a deviation from the upstream templates not recorded in `coordinator/prompts/README.md`.

## Untrusted text and credentials

Source: https://github.com/relomy/software_factory/issues/3 (story 16).

- Flag issue, PR or comment text reaching shell expansion. Pass it only as prompt arguments.
- Flag a Sandcastle `!` block that interpolates untrusted text.
- Flag a GitHub credential inside the model sandbox. GitHub reads and writes happen host-side in the coordinator.
- Flag a factory write that skips the writer rule, or a run that omits the writer identity from its record. Rule: `docs/coordinator/writer-identity.md`. Source: https://github.com/relomy/software_factory/pull/13.

## Tests

- Use Node APIs for platform-dependent test commands. The [test portability rule](scripts/test-portability.mjs) runs in repository lint and pre-commit.
- Flag a behaviour change without a test written first.
- Flag a unit test that uses temporary state other than temporary git repos and fixture runners at the coordinator seam.
- Flag a unit test that touches the network or a real model.

- Flag a test that depends on untracked or generated checkout files (`.husky/_`, `.env`) or on CI-only environment variables (`GITHUB_HEAD_REF`). It must pass in a clean `npm ci --ignore-scripts` checkout. <!-- docs-paths: ignore-next-line -->
