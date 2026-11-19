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

## Graduation

A rule is graduated when the report shows 0 files and no Allowance entry remains for that rule.

## Operator pitfalls

- **Stale-base merges:** when main has moved, update the branch and re-run CI before merging.
- Check that main is green before labelling the next ticket.
- Keep fixture lists current in `coordinator/hook-fixture-source.mjs` and the copy list in `scripts/test-portability.test.mjs`.
- CI needs `fetch-depth: 0`; a shallow clone makes the growth guard fail closed.
- For #93, reviewer commits retitle factory PRs, so check the PR title before squash-merging.
