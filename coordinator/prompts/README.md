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
- Added `prTitle` and `prBody` to successful implementation results, with the pinned `/pr` template as `{{prTemplate}}`. The title must be one line and follow the target repo's own title or commit-subject convention; it is not validated against this coordinator repo's format. Missing or malformed PR text returns a `question`, so the run ends `needs-human` before creating a draft. The `implemented` example in "Done" carries both fields, and `sandcastle-runner.test.mjs` runs each phase prompt's result example through the real runner and the engine, so an example the engine would reject fails a test.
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
- "Preserve functionality" (adaptation): scoped to behavior the request or a concrete finding from the SPEC,
  CORRECTNESS and STANDARDS stages does not require changing; it now ends the SIMPLIFICATION stage. An HTML comment in the
  template marks it.
- "Run tests and type checking" replaced by the `{{checks}}` from the target repo's `.factory.json`.
- No push or pull-request changes; no uncommitted changes; may ask a question.
- `<promise>COMPLETE</promise>` replaced by one `<factory-result>` block (`reviewed` or `question`).
- Added optional `prTitle` and `prBody` to `reviewed` results when a reviewer commit changes the branch. For `--review-pr`, the prompt receives the existing PR title and full body so the reviewer can update the model-written portion while preserving the existing marker, closing directive and starting commit. The coordinator updates the footer's `Head`; model-written text cannot contain coordinator markers or GitHub closing directives. Invalid reviewer text with a commit ends `needs-human` before publication.
- Single-pass restructure (experiment context #44, operator request 2026-11-10): the Sandcastle process (understand,
  improve, check correctness, balance, standards, preserve) is reordered into stages in one model call and one
  context (since split further, see the next entry): SPEC (each acceptance criterion against code and tests, with evidence
  labelled `tested`, `inferred`, `partial`, `missing` or `wrong`, plus negative cases and scope creep), STANDARDS (repo
  rules, correctness, security, and tests where appropriate), SIMPLIFICATION (the original clarity bullets and balance
  warnings, kept verbatim), and FIX AND VERIFY. The earlier stages record findings and make no edits; the last fixes or declines each,
  runs the checks once and commits. The review is not repeated after fixes. Reason: the simplification-only framing
  let a reviewer refactor the diff's own code without testing the acceptance criteria against it. This is not a
  multi-agent review: no subagents, no second model call, no new semantic gate.
- Standards split from correctness, plus a code-smell baseline (operator direction 2026-11-11): the single-pass review now has
  five stages, SPEC, CORRECTNESS, STANDARDS, SIMPLIFICATION, and FIX AND VERIFY; stages 1 to 4 only read and record findings.
  CORRECTNESS takes the correctness, security and test-presence bullets that STANDARDS carried, wording unchanged. STANDARDS
  keeps the repository-standards bullet (CODING_STANDARDS.md, AGENTS.md or CLAUDE.md, GLOSSARY, ADRs) and adds a short
  baseline of named code smells drawn from Fowler's code-smell catalogue; the list lives only in `review.md`'s STANDARDS
  stage. Message Chains and Refused Bequest are left out: typical targets have little inheritance or call-chaining, and a
  short list keeps reviewers focused. Smells are
  judgement calls that yield to the repository's own rules and to tooling. The baseline lives in the prompt, not in this
  repository's CODING_STANDARDS.md, because the factory reviews other repositories too. The `summary` report gains a
  `Correctness` section. Still one model call, no subagents.
- Red tests, listed findings and cited standards (operator decision 2026-11-11, from the #78 runs on PR #85): a test counts
  as evidence (`tested`) only when the reviewer has seen it fail without the change (revert or mutate the code under test,
  run the test, restore); a new test that also passes on the base is a finding, and the criterion is `inferred`. Every stage
  ends with its findings, each with `file:line`, or "none" and what was checked; findings are listed whether or not stage 5
  fixes them, and the report's `summary` carries them all with `file:line`. Each STANDARDS finding cites the repository rule
  (file and line) or names the smell from the baseline. The preamble also says the run is unattended and the reviewer must continue through every stage and finish with the `<factory-result>` block (operator decision 2026-11-11; in the #78 dogfood run the reviewer ended its turn with an interim message at the stage 4/5 boundary, leaving no result). Reason: one review stopped after noticing a test that passed on the
  old code, and the rescue review missed that gap and reported "no violations or smells" without naming anything checked.
  Still one model call, no subagents, no new gate.
- Report: `reviewed` may also carry `prTitle` and `prBody`; `question` carries its questions. The `summary` string carries
  `Spec`, `Correctness`, `Standards` and `Simplification` sections, each finding marked fixed, declined or unresolved with
  evidence. An unresolved correctness finding or a material ambiguity is not reported as `reviewed`; it uses the
  existing `question` result.
- The `--review-pr` title and body are passed separately from discussion (`readDiscussion` still reads comments
  and reviews only), preserving the distinction between PR metadata and human discussion.

## Continuation prompts (no Sandcastle counterpart, #76, #103)

The runner reads each turn into one of three outcomes: **missing** (no `<factory-result>` block), **invalid** (a block is present but its content is not valid JSON or is the wrong shape for the phase, or the turn has several blocks) or **valid**. When a turn is missing or invalid, the coordinator resumes
the model's own session once with a short follow-up. The texts live in `sandcastle-runner.mjs` (`CONTINUATION_PROMPT` and `invalidResultPrompt`), not in a
template file, and are not templated. A **missing** result gets:

> You ended without a <factory-result>. Finish the task and emit exactly one <factory-result> block.

An **invalid** result gets a second prompt, because the first one would be false for a block that was present. It quotes the actual error text (the `JSON.parse` message, the validation message from `coordinator/result-shape.mjs`, or how many blocks were found):

> A <factory-result> block was present but could not be used: <error text>. Emit exactly one corrected <factory-result> block, with no other change to the task.

The error text is also stored as `continuation.reason` and in the phase evidence (`resultRead`). Both apply to every agent phase, add no other arguments, and carry no new rules; the phase prompt's result format still governs.
The turn is recorded in run state (see "Continuation after a missing result" in `coordinator/README.md`).

If an implementation or correction result is still **invalid** after the resume, the run ends `needs-human` (exit code 3, reason kind `invalid-result`), not `failed`. The model's commit, if any, stays on the local task branch and the configured checks run on it once, with no correction; nothing is pushed or published. The report and the CLI summary give the error, the raw block and the evidence paths, and print the preserve command (and, in the report, the push command) for an unpushed commit. Nothing from the damaged block is used as a summary, choice or head. A **missing** result after the resume still ends `failed`, and readiness still ends `failed` for an invalid one.

A **review** result still invalid after the resume is decided from git, never from the block. With a reviewer commit the run ends `needs-human` (reason kind `invalid-result`, exit 3): no final checks, no push, the pull request left as it was, the commit kept local, because nobody can tell whether the reviewer meant "done" or "question". With no reviewer commit the run ends `human-review` (exit 0, no reason kind): the factory finished its own steps and only the verdict is missing, but the pull request stays draft and is never marked ready, so **exit 0 there does not mean the PR is ready**. Either way, when the run has a pull request, one comment holds the raw text fenced and labelled unparsed model output (deduplicated by a run-scoped marker); with `--no-writers` the raw text stays in the run state and the report.

## readiness.md / correction.md

Short, in the same style. Correction wraps findings in `<findings>` as data and shares the
implementation result shape.

## exploration.md

Explore has no upstream Sandcastle counterpart. It uses the same native prompt-file substitution,
task sandbox, source Git guard, private evidence capture and bounded continuation mechanism.
The prompt asks for autonomous investigation, competing explanations, qualified findings and a
self-contained report. It permits disposable experimental edits and forbids delivered changes,
commits and GitHub actions. The runner rejects recorded commits or a moved HEAD and the coordinator
discards the experimental worktree. Unlike readiness, Explore does not require a clean worktree
after the investigation and never changes labels. Full originating issue metadata, body and all
comments are prompt arguments; none is interpolated into a shell command.
The `linkedContext` argument adds bounded first-hop GitHub issue/document reads plus explicit
inaccessible and omitted reference records (#137). Linked context has its own count/byte budget
and cannot replace the complete originating discussion. The prompt forbids further external
traversal, asks for relevant supplied references to be considered, and requires disclosure of
references actually read, material omissions and affected conclusions. The host appends its
reference ledger even to deadline reports; model statements and factual relevance remain the
investigator's responsibility.
The `evidenceDirectory` argument names a private directory in that same existing writable runtime
mount for material patches, command output and supporting artifacts, saved before reverting an
experiment. Reports and milestone drafts require a baseline, material experiment records with
inline commands/changes/expected and observed results, relative artifact references, and explicit
missing-evidence limitations qualifying conclusions. The host retains the record and renders the
inline evidence in the comment; it discloses unavailable artifact references without reading
outside the evidence directory. Artifact contents and factual quality are not mechanically verified.
The `draftDirectory` argument names an owner-only directory within the existing writable runtime
mount. At meaningful milestones the prompt asks for standalone report-shaped JSON files, atomically
renamed to increasing numeric filenames. These private artifacts persist independently of the final
model response and worktree disposal. On deadline the host selects the latest usable draft and
publishes it as partial, or posts a failure notice; it never starts a rescue agent (#134).

Deviation (#22): `correction.md` has no Sandcastle counterpart, and its findings now carry a coordinator-verified
label per finding: `[introduced]`, `[pre-existing]`, `[unknown]` (check failures, attributed by re-running the checks on
the starting commit; see `check-attribution.mjs`) or `[hook gate]` (a hook the model's commits skipped). The Blocking
findings section gained a short legend telling the model to fix introduced, unknown and hook-gate findings and to leave
pre-existing ones alone. The labels are part of the `findings` argument, so no new template argument was added. The
model's own claims never decide a label.
