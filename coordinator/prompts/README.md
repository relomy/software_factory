# Phase prompts

Templates are Sandcastle 0.14.0 native prompt files (`promptFile` plus `promptArgs`). Arguments are
substituted once and never expanded or executed (validated in `native-templating.test.mjs`). Templates
contain no `!` shell blocks. Sandcastle does not expand `@file` itself, so standards files are named in
conditional prose.

`implementation.md` derives from `sequential-reviewer/implement-prompt.md` and `review.md` from
`sequential-reviewer/review-prompt.md`. `readiness.md` and `correction.md` have no Sandcastle counterpart.

## Deviations from the Sandcastle text (implementation.md)

- Dropped the RALPH persona, the "Open issues" `!` block and the "Recent RALPH commits" `!` block, and
  the priority order; context is the task args (`taskId`, `title`, `baseCommit`, `currentCommit`,
  `request`, `discussion`).
- `npm run typecheck` / `npm run test` replaced by the configured `{{checks}}`.
- Commit message: dropped the `RALPH:` prefix and PRD reference.
- Dropped "Pull in the parent PRD".
- Step 6 "Close" replaced by "Report"; no push, merge, issue comments or closing (coordinator owns them).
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
- "Run tests and type checking" replaced by the configured `{{checks}}`.
- No push or pull-request changes; no uncommitted changes; may ask a question.
- `<promise>COMPLETE</promise>` replaced by one `<factory-result>` block (`reviewed` or `question`).

## readiness.md / correction.md

Short, in the same style. Correction wraps findings in `<findings>` as data and shares the
implementation result shape.
