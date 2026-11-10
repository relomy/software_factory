# Phase prompts

Templates are Sandcastle 0.14.0 native prompt files (`promptFile` plus `promptArgs`). Arguments are
substituted once and never expanded or executed (validated in `native-templating.test.mjs`). Templates
contain no `!` shell blocks. Sandcastle does not expand `@file` itself, so standards files are named in
conditional prose.

`implementation.md` derives from `sequential-reviewer/implement-prompt.md` and `review.md` from
`sequential-reviewer/review-prompt.md`. `readiness.md` and `correction.md` have no Sandcastle counterpart.

## Deviations from the Sandcastle text (implementation.md)

- Kept the RALPH persona line; the second sentence names the single task.
- Removed the `RALPH:` commit prefix requirement (operator concurrence 2026-11-10, superseding the earlier decision to keep it):
  the prefix conflicted with a target repo's commit-msg hook, and the model resolved the conflict by bypassing hooks (#25).
  Step 5 now tells the model to follow the target repo's commit conventions (hooks, contributing docs, recent history); the
  content list (task completed, key decisions, files changed, blockers) stays as guidance that yields to the repo's format.
- Added a rule forbidding hook bypass (`--no-verify`, `core.hooksPath` override, or any other way of disabling hooks) and saying
  to fix the commit, or report a blocker, when a hook rejects it. `correction.md` (no Sandcastle counterpart) carries the same rule.
- Dropped the "Open issues" `!` block, the "Recent RALPH commits" `!` block, and the priority order (it only
  makes sense when choosing among issues; one task is given); context is the task args (`taskId`, `title`, `baseCommit`, `currentCommit`,
  `request`, `discussion`). `baseCommit` is the run's starting commit, except in the `review` phase of a `--review-pr` run, where
  it is the merge-base with the pull request's target branch (the starting commit there is the PR head, which would make the
  reviewer's `git diff` and `git log` empty). The template text is unchanged.
- `npm run typecheck` / `npm run test` replaced by the `{{checks}}` from the target repo's `.factory.json`.
- Commit message: PRD reference dropped.
- Dropped "Pull in the parent PRD".
- Step 6 "Close" kept in place; `{{CLOSE_TASK_COMMAND}}` is replaced by `{{closeStep}}`, defined once as `CLOSE_STEP` in `prompts.mjs`: record the summary in the `<factory-result>` block; the coordinator posts the issue report and closes via PR merge. No push, merge, issue comments or closing by the agent.
- Blocked rule: report the blocker in the result instead of commenting on the issue.
- "Done" `<promise>COMPLETE</promise>` replaced by one `<factory-result>` JSON block
  (`implemented` with summary/choices, or `question` with questions/blocker).
- Added a conditional pointer to CODING_STANDARDS.md, AGENTS.md, CLAUDE.md, GLOSSARY and ADRs.

## Deviations from the Sandcastle text (review.md)

- `!` branch diff and commit log replaced by instructions to run `git diff` / `git log` from the starting
  commit; `{{BRANCH}}` / `{{TARGET_BRANCH}}` replaced by task args.
- Added the task request and issue discussion as data blocks.
- `@.sandcastle/CODING_STANDARDS.md` replaced by conditional prose naming CODING_STANDARDS.md, AGENTS.md,
  CLAUDE.md, GLOSSARY and ADRs when present.
- Dropped the TypeScript-specific "`any` types" wording.
- "Preserve functionality" (adaptation): scoped by "Preserve functionality not required to change by the
  request or by a concrete finding." An HTML comment in the template marks it.
- "Run tests and type checking" replaced by the `{{checks}}` from the target repo's `.factory.json`.
- No push or pull-request changes; no uncommitted changes; may ask a question.
- `<promise>COMPLETE</promise>` replaced by one `<factory-result>` block (`reviewed` or `question`).

## readiness.md / correction.md

Short, in the same style. Correction wraps findings in `<findings>` as data and shares the
implementation result shape.

Deviation (#22): `correction.md` has no Sandcastle counterpart, and its findings now carry a coordinator-verified
label per finding: `[introduced]`, `[pre-existing]`, `[unknown]` (check failures, attributed by re-running the checks on
the starting commit; see `check-attribution.mjs`) or `[hook gate]` (a hook the model's commits skipped). The Blocking
findings section gained a short legend telling the model to fix introduced, unknown and hook-gate findings and to leave
pre-existing ones alone. The labels are part of the `findings` argument, so no new template argument was added. The
model's own claims never decide a label.
