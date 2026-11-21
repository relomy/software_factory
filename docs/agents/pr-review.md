# Reviewing a PR

1. Check out the PR head detached in a worktree: `gh pr checkout <number> --detach`.
2. `npm run setup`, then `npm test` and `npm run format:check`; report any failure with the failing test names.
3. Run the `code-review` skill on the diff against the base.

An unmet acceptance criterion or failed gate is a blocking finding: record it, then complete the rest of the review, including the remaining criteria.
