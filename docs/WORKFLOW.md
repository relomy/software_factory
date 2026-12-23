# Workflow

## Opening a PR

- Write the title in the commit-subject format from [CODING_STANDARDS.md](../CODING_STANDARDS.md#enforced-by-tooling) (squash merges reuse it).
- Write the body from [pr-template.md](../coordinator/prompts/pr-template.md).
- Check the draft body before `gh pr create` and before each body-only edit, which CI does not re-check: save it to a file and run `GITHUB_REPOSITORY=relomy/software_factory GITHUB_TOKEN="$(gh auth token)" node scripts/pr-issue-references.ts --body-file <path>` (see [ci.md](ci.md#pr-issue-references)). Every `#N` needs a keyword: `Fixes`, `Closes`, `Resolves`, `Refs`, `Part of` or `Blocked by`. Each takes one reference, except the `Blocked by: #<n>, #<n>` line from [issue-tracker.md](agents/issue-tracker.md), which takes a list; GitHub closes only the first issue of `Fixes #1, #2`.
- In a Claude Code session, a repo-scoped hook (`.claude/settings.json`) also checks the body on `gh pr create`, `gh pr edit` and `gh pr merge`, and blocks an unmarked `#N`; merge re-reads the PR's current body. It does not cover Codex agents, a terminal `gh` or the web UI, and it allows the command, with a warning, when it cannot check. See [ci.md](ci.md#claude-code-hook).
- A PR that adds, removes or reorders an agent step updates [how-a-run-works.md](how-a-run-works.md): one diagram per kind of run, a box only when an agent step or a main outcome changes.
- End at a ready-for-review PR. CI is the gate; the operator merges, only on a green CI check.

## Updating a PR branch

Update a PR branch when it conflicts with `main`, or when `main` has changed tooling, dependencies or CI since the branch was cut (CI tests the PR head, so an old branch can fail with a misleading error). Being behind is not a reason by itself.

Apply [`agent:update-branch`](coordinator/run-lifecycle.md#updating-a-pull-requests-branch). If it stops because of workflow files, or you already have the branch checked out, merge `origin/main` locally, run the checks and push. Never rebase or force-push a PR branch.

Stop when the PR is open and its CI has finished; fix a failure your change caused, and stop and report any other. Report: PR URL, head SHA, CI result, and the final text if it differs from the above.

## Reviewing a PR

1. Check out the PR head detached in a worktree: `gh pr checkout <number> --detach`.
2. `npm run setup`, then `npm test` and `npm run format:check`; report any failure with the failing test names.
3. Run the `code-review` skill on the diff against the base.

An unmet acceptance criterion or failed gate is a blocking finding: record it, then complete the rest of the review, including the remaining criteria.

## After review

After triaging and addressing review findings, the orchestrator posts one PR comment covering every finding: mark each as fixed with its commit SHA, or declined with the reason. Verify the published comment; the review round is complete once it is verified. Use a normal PR comment, not a formal approval or request-changes review from the operator account.

A substantive rework after review (new mechanism, workflow or permissions) gets a re-review of the delta before the PR is marked ready; test-only fixes are exempt.
