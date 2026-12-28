# Ratchet rollout

## Starting a rollout

Add the rule to `.oxlintrc.json`, run `node scripts/ratchet-cli.ts --init`, and commit the resulting Allowance with the rule in one PR. `npm run lint` must pass.

The Allowance growth guard rejects an entry above the merge-base, so a seed is allowed only in the diff that first adds the rule: `introducedRules` in `scripts/ratchet-new-entries.ts` compares the rules `.oxlintrc.json` enables at the base and at the head (root and `overrides`, `off` excluded), and an entry for a rule enabled only at the head may exceed the base up to the live count, provided the base Allowance holds no entry for that rule in any file. Ids are compared as oxlint reports them (`@typescript-eslint/x` and `typescript/x` are `typescript(x)`), so respelling a rule is not introducing it, and a rule the base already counts, including one a category turns on and the diff now lists explicitly, cannot seed again. Once that diff merges the base counts the rule, so a graduated or shipped rule cannot be re-seeded, and a later PR cannot grow it. A rule switched `off` and later on again is a graduation: it seeds only if `--shrink` already dropped its entries, and the flip from `off` to on in `.oxlintrc.json` is what a reviewer sees. A category-enabled rule with no base entry (no violation at the base) is not told apart from a new one. `--staged` measures no live count and cannot bound a seed; the default, scoped and `--committed` runs do. A rule that a category turns on without naming it in `.oxlintrc.json` is not introduced; name it.

### Plugin rules (`quality/*`)

`quality/no-object-parameters` comes from the shared `ts-standard` config at `error`, and the ratchet counts it as `quality(no-object-parameters)`. `.oxlintrc.json` also names it, because the ratchet reads that raw file and does not follow `extends`; without the local line the seed fails with "allowance grew". It was seeded in the `ts-standard` v0.3.0 bump with `node scripts/ratchet-cli.ts --init` (15 hits in 11 files). A new hit in a new file fails; a new hit in an already allowed file does not. Shrink with `node scripts/ratchet-cli.ts --shrink` after fixing hits.

### Type-aware rules

`typescript/no-unsafe-argument`, `-assignment`, `-call`, `-member-access` and `-return` run for `**/*.ts` only, through `oxlint-tsgolint`. They flag every use of an `any` value, whatever its spelling, so a type derived from `JSON.parse` is no way around `typescript/no-explicit-any`. When a move forces `any`, write the keyword with `// oxlint-disable-next-line typescript/no-explicit-any -- <reason>, until <ticket>`.

tsgolint discovers `tsconfig.json` upward from each file and ignores oxlint's `--tsconfig`. `scripts/tsconfig.json` and `coordinator/tsconfig.json` extend `tsconfig.scripts.json`, the config `npm run typecheck` uses; keep their `include` in step with it. Without them tsgolint falls back to default compiler options and types Node built-in imports as `error` types.

JavaScript is out of scope for these rules: its diagnostics are mostly untyped JS and unresolved imports, and it is converted to TypeScript. A conversion therefore brings typed counts the JavaScript file never measured. The growth guard admits a typed-rule entry on a `.ts` that Git detects as renamed from tracked JavaScript, up to the live count, and `--transfer <old>.mjs <new>.ts` writes it (`seedConversion` in `scripts/ratchet-transfer.ts`). The entry then only shrinks. A new `.ts` that is not a detected rename, a rename from a `.ts` and a rename to a JavaScript file get no such entry. The carry is bounded by the live count of the converted file, so it also admits `any` written in the converting diff, up to Git's rename similarity (50% by default); keep a conversion a move, as the coding standards ask.

## Burn-down tickets

Make each ticket cover one module and its test file. Split along seams using the [Splitting files standard](../CODING_STANDARDS.md#splitting-files); each split PR deletes its own Allowance entry.

## Serial release

Merge the split PR, then label the next ticket. Keep one split open at a time.

## Transfer, shrink, report

- Move an Allowance after a file rename with `npm run ratchet:transfer -- <from> <to>`. A renamed count-rule file is still compared with its pre-move content; see [Count rules](#count-rules).
- Stage the rename (`git mv`) before transferring. When transfer carries an Allowance entry to the destination, the staged and pull request checks require Git to detect the rename in their respective comparisons.
- When `<to>` is TypeScript, transfer drops the `typescript-only` entry of `<from>` and carries the other rules' entries across. If `typescript-only` is the sole entry, transfer requires a `.ts` destination and verifies the Git-detected rename from the merge-base before deleting the entry. The deletion leaves no source-to-destination record, so later staged and committed checks cannot distinguish that transfer from an independent deletion and addition. A JavaScript destination never receives a `typescript-only` entry.
- Tighten entries after fixes with `npm run ratchet:shrink`.
- Review counts with `npm run ratchet:report`.

## Count rules

A rule whose violations carry a per-file count (a measure) is a count rule.
Count rules remain a generic ratchet mechanism for rules whose violations carry a per-file count. The former line-count rule has been removed; ts-standard now enforces a 5,000 estimated LLM-token budget directly. Split along a concept, not by size.

Four count rules are live: the two [assertion rules](#type-and-non-null-assertions), `eslint(max-lines-per-function)` (200 lines, blank lines and comments not counted) and `eslint(complexity)` (40), the limits `ts-standard` v0.9.0 sets for production code. Test files are exempt through the same override as in `ts-standard`. The count is the file's total excess: the sum, over its functions, of how far each is past the limit, so a longer listed function raises it and so does a second function that goes over. `measure` receives only the file's text, so it lints that text with oxlint in a scratch directory and sums the excess it reports; it agrees with `npm run lint` at the head and at the merge-base. `.oxlintrc.json` names both rules with the same limits, options and test-file override, because the ratchet does not follow `extends`; `scripts/ratchet-count-rules.test.ts` fails when they differ from `ts-standard`. To fix a listed function, split it by the jobs it does, not by size: a cut that only brings the number under the limit leaves one tangled job in two pieces.

The Allowance entry for a count rule stays `1`. It stores no number: it exempts
the file only while its count does not grow past the count of the same file at
the merge-base. There is nothing to seed, lower or migrate; `--init` writes `1`.

- **Check:** a listed file that still violates fails when its count exceeds its
  count at the comparison base. A count at or under the base passes, and a
  reduction locks in when the PR merges. A branch cut before a reduction can
  regrow only to its own base length.
- **Which tree:** the check reads the worktree for default and scoped runs, the
  index for `--staged`, and `HEAD` for `--committed <comparison-revision>`.
  Partially staged files use their staged content under `--staged`.
- **Compared with:** the merge-base with the first of `RATCHET_BASE_REF`,
  `FACTORY_DIFF_BASE` and `origin/main` for default and
  scoped runs, `HEAD` for `--staged`, and the merge-base of the comparison
  revision and `HEAD` for `--committed` (`resolveBase` in
  `scripts/ratchet-base-allowance.ts`). On a pull request that is the point
  where it branched, so a file main shrank, or an Allowance entry main removed,
  after the branch point is not charged to a pull request that never touched it.
  On a push to the default branch the comparison is already an ancestor of
  `HEAD`, so it is used as is. This covers the Allowance growth guard as well as
  the count check. Known residual gap: a stale pull request can regrow a file
  main shrank after the branch point, back to its own base length, and still
  pass; the next push-to-main run catches it after the merge.
- **Changed files only:** only files that differ from that base are compared,
  since an unchanged file cannot have grown. The worktree run counts untracked
  files that are not ignored, and renamed-to paths count as changed. The check
  fails closed when Git cannot list the changes.
- **Renames:** when Git reports a rename, the base content is read from the
  renamed-from path, so a move never reads as growth. Run
  `npm run ratchet:transfer` as usual to carry the entry. The rename must be
  one Git detects; `--transfer` cannot make it so.
- **No base content:** a file over the limit that has no content at the base
  (a new file, or a rename edited past Git's similarity threshold) gets no free
  pass, even when the base Allowance already lists its path. A new entry fails
  the Allowance growth guard; a stale base entry fails the count check with
  "no content at the merge-base". Split the file instead.
- **Obsolete entries:** an entry whose file is deleted or no longer violates is
  not compared. Remove it with `npm run ratchet:shrink`.
- **Report:** `--report` keeps its diagnostic counts.
- **Fail closed:** when the merge-base cannot be found the check fails, as for
  the Allowance growth guard.

Every other rule keeps its current meaning: its entry exempts the file as a
whole, and its count is a tolerated number of violations.

A new count rule needs a definition in `scripts/ratchet-count-rules.ts`: its
unit, its limit, and a function from file content to the count.

## Type and non-null assertions

`typescript/consistent-type-assertions` (`assertionStyle: "never"`, so `as const` and `satisfies` pass) and `typescript/no-non-null-assertion` are [count rules](#count-rules) with limit 0, each counted and listed separately, for production and test code. The count is the number of assertions in the file. A file with no entry may hold none; a listed file may not hold more than it did at the merge-base.

There is no escape hatch:

- **Disable comments do not apply.** oxlint obeys them and has no option to ignore them, so the measure misspells each directive before linting, and `scripts/ratchet-hidden-casts.ts` reports the assertions that a directive hides from the main run.
- No helper module is exempt, and no entry is added or raised.
- A split must remove the assertions it moves: the new file has no content at the merge-base.
- A `.mjs` to `.ts` conversion arrives with none: it is compared with a JavaScript file.

Replace an assertion with one of the alternatives in the [coding standards](../CODING_STANDARDS.md#process-tests-and-boundaries). The move proof shows each removal, as an `erased non-null assertion` advisory or a runtime difference for a guard.

## TypeScript for new paths

The `typescript-only` rule covers tracked `.js`, `.mjs`, `.cjs`, and `.jsx`
files, including tests and fixtures. Existing JavaScript stays editable. Use
TypeScript for every new code path, including copies, moves, and extractions.
When converting a file, rename it with `git mv` and run
`npm run ratchet:transfer -- <old>.mjs <new>.ts` once: it removes the
`typescript-only` entry and carries the file's other entries. Remove the
JavaScript Allowance entry when deleting a file. A conversion lands as its own
PR, never inside a feature PR. Use `npm run ratchet:shrink` to remove obsolete
entries and `npm run ratchet:report` to list the live JavaScript paths under the
rule's `paths` field.

A `typescript-only` entry can only be removed, never added or raised: the
Allowance growth guard compares it with the merge-base, so an empty base
Allowance admits no JavaScript. Running `--init` preserves those entries.

Pre-commit checks the index against HEAD even when only the Allowance changed.
Intent-to-add paths enter the inventory when their contents are staged.
Default local lint also checks for Allowance growth against the merge-base
with the first of `RATCHET_BASE_REF`, `FACTORY_DIFF_BASE` and `origin/main`; a
base named by either variable must resolve, or lint fails naming the variable.
With neither set, `origin/main` is used when that ref is available.
CI checks the committed tree against the pull request base or the pre-push
default-branch tip. Run the CI lint check locally with
`npm run lint -- --committed <comparison-revision>`.

## Graduation

A rule is graduated when the report shows 0 files and no Allowance entry remains for that rule.

## Operator pitfalls

- **Stale-base merges:** when main has moved, update the branch and re-run CI before merging.
- Check that main is green before labelling the next ticket.
- Keep fixture lists current in `coordinator/hook-fixture-source.ts` and the copy list in `scripts/test-portability.test.ts`.
- CI needs `fetch-depth: 0`; a shallow clone makes the growth guard fail closed.
