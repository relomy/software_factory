# Ratchet rollout

## Starting a rollout

Add the rule to `.oxlintrc.json`, run `node scripts/ratchet-cli.ts --init`, and commit the resulting Allowance with the rule in one PR. `npm run lint` must pass.

## Burn-down tickets

Make each ticket cover one module and its test file. Split along seams using the [Splitting files standard](../CODING_STANDARDS.md#splitting-files); each split PR deletes its own Allowance entry.

## Serial release

Merge the split PR, then label the next ticket. Keep one split open at a time.

## Transfer, shrink, report

- Move an Allowance after a file rename with `npm run ratchet:transfer -- <from> <to>`.
- Tighten entries after fixes with `npm run ratchet:shrink`.
- Review counts with `npm run ratchet:report`.

## TypeScript for new paths

The `typescript-only` rule covers tracked `.js`, `.mjs`, `.cjs`, and `.jsx`
files, including tests and fixtures. Existing JavaScript stays editable. Use
TypeScript for every new code path, including copies, moves, and extractions.
Remove the JavaScript Allowance entry when converting or deleting a file. Use
`npm run ratchet:shrink` to remove obsolete entries and `npm run ratchet:report`
to list the live JavaScript paths under the rule's `paths` field. Other rules
can still transfer their allowances when a file moves.

The rollout verifies the exact seed using the JavaScript inventory from
`1c10d626678b760b9bd3b8a35920d229b9c9c797`, after the TypeScript tooling
pilot. A base advance such as a README edit can leave that inventory intact
through a PR comparison, rebase, or squash merge. Bootstrap requires both the
rollout parent and the comparison history to precede activation. Subsequent
commits may only remove TypeScript-only entries. Running `--init` preserves
those entries. Remove the one-time bootstrap code and its activation tests
once the default branch contains the seed and CI's comparison revision
includes it.

Pre-commit checks the index against HEAD even when only the Allowance changed.
Intent-to-add paths enter the inventory when their contents are staged.
Default local lint also checks for Allowance growth against the merge-base
with `origin/main` when that ref is available.
CI checks the committed tree against the pull request base or the pre-push
default-branch tip. Run the CI lint check locally with
`npm run lint -- --committed <comparison-revision>`.

## Graduation

A rule is graduated when the report shows 0 files and no Allowance entry remains for that rule.

## Operator pitfalls

- **Stale-base merges:** when main has moved, update the branch and re-run CI before merging.
- Check that main is green before labelling the next ticket.
- Keep fixture lists current in `coordinator/hook-fixture-source.mjs` and the copy list in `scripts/test-portability.test.mjs`.
- CI needs `fetch-depth: 0`; a shallow clone makes the growth guard fail closed.
