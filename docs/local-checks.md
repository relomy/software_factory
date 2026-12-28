# Local checks

This document covers how each local check works: git hooks, dependency boundaries, and lint and typecheck config.

A new test file or a changed phase result schema or prompt can break a contract test that imports neither: `scripts/unit-test-files.test.ts`, `coordinator/sandcastle-runner-prompt-examples.test.ts`. Run them by name.

`npm run docs:paths` fails on a Markdown link or backticked repo path that does not exist. Put a `docs-paths: ignore-next-line` HTML comment above an intentional example. Tokens containing `<`, `{`, `}`, `$` or `…` count as placeholders, and globs must match tracked files.

## Git hooks

The pre-commit hook is configured in `lint-staged.config.mts`, which lists each staged-file check. Small commits target a pre-commit time under three seconds; if it drifts past that, the remedy is `tsc --incremental`, not dropping the check.

## Dependency boundaries

`npm run boundaries` runs dependency-cruiser over `coordinator/` and `scripts/` with `scripts/dependency-cruiser.config.ts` (in `npm test` and the CI `test` job). The config holds the rules and the list of split folders; add a new split folder to that list. Import cycles are enforced by the oxlint `import/no-cycle` rule, not here ([Lint and typecheck](#lint-and-typecheck)). The check is repo-local while it is a pilot, not part of `ts-standard`.

## Lint and typecheck

Oxlint is pinned in the lockfile; see the [ratchet rollout procedure](ratchet-rollout.md). `npm run lint` runs oxlint once with `--format json` and hands every diagnostic to the ratchet (`scripts/ratchet-cli.ts`), which prints each failing diagnostic as `file:line:column: rule: message`. Warnings count exactly like errors. Every rule is ratcheted uniformly: a diagnostic passes only when the checked-in allowance `scripts/ratchet-allowance.json` has an entry for its file and rule (a count rule such as function length or complexity also needs its count not to grow past the merge-base: [Count rules](ratchet-rollout.md#count-rules)), so a rule with no entries is an ordinary lint error and graduating a rule needs no config change. The 5,000 estimated LLM-token budget (`ts-standard/max-llm-tokens` in `.oxlintrc.json`) is an ordinary lint error with no Allowance entries; it estimates `ceil(trimmed character count / 4)` and includes comments and tests.

A count-rule entry is an exemption, not a ceiling: a listed file fails when its count grew past the same file at the merge-base, following renames ([Count rules](ratchet-rollout.md#count-rules)). Regenerate the allowance with `node scripts/ratchet-cli.ts --init`. Local oxlint checks compare Allowance growth at the merge-base with the first of `RATCHET_BASE_REF`, `FACTORY_DIFF_BASE` (the commit a factory run gives its sandbox, whose repository has no remote) and `origin/main`. A base named by either variable that does not resolve fails lint with a message naming the variable and its value, with or without a remote; it never falls back to HEAD. With neither set and no `origin/main`, a repository with no remote compares with HEAD. If the merge-base cannot be found, lint fails closed with a message naming the base ref, so fetch history (`git fetch --unshallow origin`) or set `RATCHET_BASE_REF`. The ratchet is TypeScript run by Node's native type stripping (erasable syntax only) and typechecked, with every other `scripts/**/*.ts`, by `tsc --noEmit` (`tsconfig.scripts.json`).

`.oxlintrc.json` turns on `typescript/no-floating-promises`, `no-misused-promises` and `await-thenable` for every linted file, with no Allowance entries. A floating promise passes only when it comes from `node:test` (`test`, `it`, `describe`, `suite`, `skip`, `todo`, `only`) or from a `SeatbeltTest` wrapper (`coordinator/test-capabilities.ts`). `ts-standard` enables them for `.ts` and `.tsx` only, so they are named in one local `overrides` entry that also covers the JavaScript extensions; that entry replaces the shared options, and a top-level entry would be ignored on TypeScript. Do not name the three rules anywhere else in the file. They are type-aware, so staged and whole-tree runs resolve files through the same `tsconfig.json` files ([type-aware rules](ratchet-rollout.md#type-aware-rules)).

Shared lint, typecheck and oxfmt settings come from `ts-standard`, pinned in `package.json` and the lockfile; upgrades are manual tag bumps. `.oxlintrc.json` extends it and keeps `ts-standard/max-llm-tokens`, the five typed `no-unsafe-*` rules, the three promise rules, `eslint/max-lines-per-function` and `eslint/complexity` (with their test-file override) literally, because the ratchet reads only that raw file. `oxfmt.config.mts` loads the shared oxfmt settings, so plain `oxfmt` uses them.
