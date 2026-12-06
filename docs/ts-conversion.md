# Converting a leaf `.mjs` to `.ts`

A batch of whole-file renames (a leaf, then the leaves that import only converted or untyped files) is its own PR, never part of a feature ([CODING_STANDARDS.md](../CODING_STANDARDS.md)). `node scripts/mjs-batch-plan.ts` plans the batches (#623): it lists the remaining tracked `.mjs` files in dependency layers (layer 0 imports no `.mjs` outside its unit), with estimated token counts, each module paired with its own test file, and the units held back by an excluded file or an import cycle. Steps:

1. `git mv` each module and its own test file (`<name>.test.mjs` to `<name>.test.ts`) in the same PR. Change nothing else yet.
2. Rewrite every importer, `.mjs` and `.ts`, plus docs that name the path (`git grep -nE '<name>(\.test)?\.mjs'`). A `.mjs` may import a `.ts` file: Node strips the types.
3. Stage, then run `npm run ratchet:transfer -- <old>.mjs <new>.ts` once per file ([ratchet-rollout.md](ratchet-rollout.md)) while the rename is still one Git detects. Then type each file with annotations only (erasable syntax: no enums, no parameter properties; change no runtime token), run `npm run ratchet:shrink`, and aim for no entry on the new files. Check `git diff -M --stat origin/main` still shows each file as a rename (`R`).
4. Typing a function that was `any` flows into its importers, which can then fail `npm run typecheck`. Fix them with erasable edits only (`!` or `as` at the call site) and list each in the PR body. Lint rejects a parameter typed `object` (`quality(no-object-parameters)`): name an interface for it (taking `unknown` and narrowing adds runtime code, which step 3 forbids). A parameter whose type has only optional fields (a weak type) rejects an importer's object that shares none of them (TS2559): write the parameter as `State & object` rather than adding a cast at every importer.
5. Prove each pair: `node scripts/test-inventory.ts --base origin/main --strip-types --pair <old>.mjs=<new>.ts` (one `--pair` per module and per test file, then the test files as paths). `RESULT: PASS (N advisory)` is the goal; the PR body justifies each advisory and every `erased non-null assertion` or `erased satisfies`.
6. Run `npm run lint`, `npm run typecheck`, `npm run docs:paths` and the tests of the renamed files and of their importers. Run `npm run ratchet:shrink` again after the last typing edit, and run `npm run lint -- --committed origin/main` only once the work is committed (it refuses a comparison revision equal to HEAD).

A leaf with no test file of its own adds none: the tests of its importers cover it, and the inventory proof lists no test pair for it. Do not write a test in a conversion PR unless a type edit needs one.

## Conversion tickets

A ticket for a conversion that a spec chose, not the planner, points its criteria at steps 1–6 above instead of restating them: restated, they drift (#773 asked for "no test edited", which contradicts steps 1 and 4: the module's own test file moves to `.ts`, and importers take erasable `!` or `as`). "No behaviour change" is proved by step 5 (`test-inventory --strip-types`, `RESULT: PASS`), not by "no test edited"; a spec's "the suite passes unchanged" means that proof plus a green suite.

Before writing the ticket, run `node scripts/mjs-batch-plan.ts` and look up each of its files. A unit the planner holds back is split first, in its own ticket or commit ([Splitting before converting](#splitting-before-converting)); the usual reason is `over N estimated tokens`, the planner's cut-off (`--max-tokens <n>`, default 3,800; #623 leaves larger files for a later decision). The estimate is the lint budget's, `ceil(trimmed character count / 4)`, so a file at the default cut-off, grown by the 90th-percentile typing ratio of 1.306 (114 merged `.mjs` to `.ts` renames, #827), stays within the 5,000-token budget. A file that `waits on` an untyped `.mjs` stays untyped at that import: name the ratchet entry the ticket expects (for example `no-unsafe-assignment` on the converted file) rather than "no entry".

## Splitting before converting

A file the planner excludes as `over N estimated tokens` is split in a commit of its own, before any rename, following [Splitting files](../CODING_STANDARDS.md#splitting-files) (a concept seam, and the PR body classifies each new file). The conversion's step 5 then takes the split commit as `--base` instead of `origin/main`. Doing it the other way round costs a patch, reset and reapply cycle (#773).

1. Move the part that leaves into a new `.ts` file, named for what it tests. A new `.mjs` file cannot get a `typescript-only` entry, so the new file is TypeScript from the start.
2. The pre-commit hook typechecks, so the split commit must compile on its own. The new file calls the module, which is still JavaScript, and TypeScript infers its signature from the body (an optional-looking argument can be required). Add a temporary assertion at the call site, `as Parameters<typeof fn>[0]`; the conversion commit types the module and removes it.
3. A fixture that both files use moves to its own file, `<name>-fixture.ts`, and both files import it. Duplicating it fails the move proof. Prove it as a pair of the old file and the fixture file, selecting what moved with `--symbol`.
4. Prove the split before committing it. Select the moved tests by title with `--test`, one pair per new file, and the fixture by name with `--symbol`:

```sh
node scripts/test-inventory.ts --base <ref before the split> --strip-types \
  --pair <old>.test.mjs=<new>.test.ts --test '<title>' --test '<title>' \
  --pair <old>.test.mjs=<name>-fixture.ts --symbol <fixture const> --symbol <fixture function>
```

`8e02e32c` split `retry.test.mjs` this way (three archive tests, and `id` and `record` as the fixture). [move-proof.md](move-proof.md) lists the options and what `RESULT: PASS` tolerates.
