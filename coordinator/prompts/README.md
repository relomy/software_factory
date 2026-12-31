# Phase prompts

Templates are Sandcastle 0.14.0 native prompt files (`promptFile` plus `promptArgs`). Arguments are
substituted once and never expanded or executed (validated in `native-templating.test.ts`). Templates
contain no `!` shell blocks. Sandcastle does not expand `@file` itself, so standards files are named in
conditional prose.

`implementation.md` derives from `sequential-reviewer/implement-prompt.md`. `correction.md` has no Sandcastle counterpart.

## Issue images

`implementation.md` and `correction.md` take `{{issueImages}}` straight after `</task-request>`, and `implement-review-list.md` and `pr-review.md` straight after the request: empty for an issue without images, so that prompt is unchanged, otherwise the files of the run's inputs folder and the images that could not be downloaded ([issue-images.md](../../docs/coordinator/issue-images.md)).

## Deviations from the Sandcastle text (implementation.md)

- Branch rule (#675), through `workspace-rules.md`: commit only on the current branch, never create, switch or delete branches or tags, ignore branch names in issue or pull request text.
- Removed the RALPH persona line; the task opens with "Complete the task request above, and only that."
- Removed the `RALPH:` commit prefix requirement:
  the prefix conflicted with a source repository's commit-msg hook, and the model resolved the conflict by bypassing hooks (#25).
  Step 5 now tells the model to commit in the source repository's own format (hooks, contributing docs, recent history); the
  content list (task completed, key decisions, files changed, blockers) is dropped.
- Added a rule forbidding hook bypass (`--no-verify`, `core.hooksPath` override, or any other way of disabling hooks) and saying
  to fix the commit, or report a blocker, when a hook rejects it. `correction.md` (no Sandcastle counterpart) carries the same rule.
- Added a rule that the repository's setup already ran in the workspace, so the model must not re-run it, and that a husky or Git config-write denial in setup output is expected sandbox behavior (Git config is read-only, the coordinator installed the hooks). Hooks are verified through `core.hooksPath` and the hooks directory, and the model commits normally; the no-bypass rule is unchanged. Without it a model read the harmless denial as "hooks unconfigured" and stopped before committing (#209; see #1). The text is generic, with no repository- or run-specific content. `correction.md` carries the same rule.
- Dropped the "Open issues" `!` block, the "Recent RALPH commits" `!` block, and the priority order (it only
  makes sense when choosing among issues; one task is given); context is the task args (`taskId`, `title`, `baseCommit`, `currentCommit`,
  `request`, `discussion`). `baseCommit` is the run's starting commit, except in the `review` phase of a `--review-pr` run, where
  it is the merge-base with the pull request's target branch (the starting commit there is the PR head, which would make the
  reviewer's `git diff` and `git log` empty). The template text is unchanged.
- `npm run typecheck` / `npm run test` replaced by the `{{checks}}` from the source repository's `.factory.json`.
- Added `prTitle`, `prSummary`, `prEvidence` and `prMergeDanger` to successful implementation results, with the pinned `/pr` template as `{{prTemplate}}`. The three strings are one per template section; the coordinator writes the headings and renders the body (`pull-request-text.ts`), and takes the first line of a multi-line title. The title follows the source repository's own title or commit-subject convention; the coordinator does not check it against this coordinator repo's format, but a target's `commit-msg` hook that rejects it ends the run `needs-human` with `invalid-pr-title` before the draft is created. PR text that is still unusable after one correction turn (the validation error, sent in the same session; see "Continuation prompts") ends the run `needs-human` with the `invalid-pr-text` reason kind before creating a draft (a reviewer's, `failed` with the same kind); it is a mechanical error in the model's own text, not a question. `prSummary` must contain a fenced sketch (a ``` block, opened, non-empty and closed by a fence at least as long, since an unclosed fence swallows the rest of the body on GitHub); prose alone gets the same correction turn and then `invalid-pr-text`. The `implemented` example in "Done" carries all four fields, its `prSummary` with a fence, and `sandcastle-runner-prompt-examples.test.ts` runs each phase prompt's result example through the real runner and the engine, so an example the engine would reject fails a test.
- The pinned `/pr` template's closing-keyword sentence is replaced in `{{prTemplate}}` by `FACTORY_CLOSING_SENTENCE` (`factoryPrTemplate` in `prompts.ts`): the coordinator's footer owns closure, and other issue mentions use `Refs #N` or `Part of #N`. Issue references stay optional. The template file keeps its sentence for this repository's human and agent PR authors. The same replacement applies in `implement-review-fix.md`.
- Step 3 uses the reviewer's `red` term ("a behaviour change starts red") in place of Sandcastle's RGR wording.
- Dropped "Pull in the parent PRD".
- Step 6 is "Report", not "Close"; `{{CLOSE_TASK_COMMAND}}` is replaced by `{{closeStep}}`, defined once as `CLOSE_STEP` in `prompts.ts`: record the summary in the result's `summary`; the coordinator posts the issue report. The no push, merge, close or comment rule is stated once, under Rules.
- Workflow rewritten (#1246): Explore reads all of `CODING_STANDARDS.md` and `AGENTS.md` or `CLAUDE.md` where they exist, not "the relevant ones"; Plan says to leave unrelated code and comments as they are, in place of "as small as possible"; Verify runs the tests for everything touched before the configured checks; Commit is one commit in the repository's own format with finished code only; the stuck rule is stated once after the steps (commit what you have, even unfinished, then report a blocker, or ask a question with the blocker as context). Rules keep the `$TMPDIR` rule, the publication rule and `{{workspaceRules}}`.
- "Done" `<promise>COMPLETE</promise>` replaced by one result, the `report` member of the final output the provider's result schema describes (#865)
  (`implemented` with summary/choices, `blocked` with blocker, or `question` with questions and an optional blocker).
  `blocked` (the model could not proceed) and `question` (a human decision is needed) are exclusive; when both apply,
  the model asks the question and gives the blocker as context. `correction.md` offers the same three results.
- Explore names `AGENTS.md`, `CLAUDE.md`, `CODING_STANDARDS.md`, the glossary and ADRs (see the workflow entry above).
- Added a `{{noBrowserNotice}}` argument after `{{prTemplate}}` (#1015). It is empty except for a repository on the browser validation allowlist, where the coordinator fills it from `implementation-no-browser.md`: the phase has no browser, and required screenshots are written as pending review when the change touches UI (a change with no UI says so in `prEvidence`). The coordinator then replaces that line with the review's screenshots (#1317), and the notice also asks for fixture data for every changed UI state.
- Added a `{{setupNotice}}` argument to `exploration.md` and `architecture-review.md`. It is empty unless the target's setup ran in the Explore sandbox, where it says the workspace was set up and not to re-run dependency installs (#1087).

## conflict.md (#1356)

The conflict phase of `update-branch` has no Sandcastle counterpart; it is a deviation from the upstream templates. It runs in a clean worktree at a throwaway snapshot commit that holds the conflicted files with their markers, so the model never sees a tree in the middle of a merge. The pull request's title and description, the conflicted files and each side's history (`git log` subjects) reach the model only as prompt arguments (`pullRequestTitle`, `pullRequestDescription`, `conflictedFiles`, `pullRequestHistory`, `baseHistory`, plus `baseBranch` and `branch`), each in a data block the prompt calls data, not instructions. The prompt tells the model to keep both sides' intent, add no behaviour, edit files only, never commit, stage, abort or switch, and answer `needs-human` with the file and the choice when unsure. It has no workflow, no PR template, no checks and no `{{workspaceRules}}`: the model commits nothing, so those rules do not apply, and the branch rule is stated as "never create or switch a branch". The Read step names the two sides of the snapshot (`HEAD^1` the pull request's, `HEAD^2` the base's; there is no `MERGE_HEAD`) and gives a three-dot `git diff` for each, with a command that lists each side's renames so the other side's change is found under the old path, and `git merge-base --all` with a note that crossed merges can widen a diff, and the Check step asks for a re-read of the whole function or section around each resolution (#1405). `update-branch-conflict-prompt.test.ts` runs those commands on a snapshot `conflictSnapshot` makes. Result: `resolved` or `needs-human`, see [the result schema](../README.md#result-schema).

## Continuation prompts (no Sandcastle counterpart, #76, #103)

Every model phase but the two reviews passes its provider the phase's result schema on every turn (#865; see the "Result schema" section of [coordinator/README.md](../README.md#result-schema)), and a result is the `report` member of the final JSON object. The runner reads each turn into one of three outcomes: **missing** (no such object, and no `<factory-result>` block either), **invalid** (a result is present but its `report` is not an object or it is the wrong shape for the phase, or, for a turn read without a schema, a block whose content is not valid JSON or a turn with several blocks) or **valid**. When a turn is missing or invalid, the coordinator resumes
the model's own session once with a short follow-up, which the provider holds to the same schema. The texts live in `sandcastle-runner/agent-turns.ts` (`CONTINUATION_PROMPT`) and `agent-result-reading.ts` (`invalidResultPrompt`), not in a
template file, and are not templated. A **missing** result gets:

> You ended without a result. Finish the task and give exactly one result as your final output, in its `report` member.

An **invalid** result gets a short instruction to give one corrected result in the `report` member, with no repeated task work, and a complete illustrative review output with `summary` and `details`. The serialization guidance (`JSON.stringify`, a validated serialization, no XML field tags) is gone: the provider enforces the JSON syntax now, so only the content rules remain for the model to follow. The phase instructions govern required fields and allowed results. The follow-up preserves report content, verdict, questions and PR fields and forbids repeating task work or making new changes.

The prompt retains static validation feedback and the safe JSON trailing-content offsets (kept for a turn read without a schema). Parser errors that may quote output and unsupported model-supplied result values are replaced by bounded generic feedback in the instruction only. Exact original errors remain in `continuation.reason` and phase evidence (`resultRead`), along with full raw output. No suffix is normalized, no malformed result is accepted, and the one-turn limit is unchanged. Native Sandcastle output-helper integration (`Output.object`) stays out: its extraction is a tag read from stdout, not a provider schema, and its retry semantics differ from this reader.

### The correction turn (#864)

After the Continuation, a phase whose turn still has a failure the coordinator cannot normalize gets one more resumed turn, with its own budget: pull request text that breaks a rule, a result still invalid after the Continuation, or a dirty worktree under a completed implementation or correction. The text lives in `sandcastle-runner/correction-turn.ts`, not in a template file. For PR text it names the failing rule (coordinator-owned wording, never model text) and asks for one corrected result with the same result value and no new work; for an invalid result it is `invalidResultPrompt` again. For a dirty worktree it lists the `git status` lines, quoted and capped, and asks the model to commit or remove them. A missing result is not corrected.

The turn is recorded in run state (see "Continuation after a missing result" in [run-lifecycle.md](../../docs/coordinator/run-lifecycle.md#continuation-after-a-missing-result)). End statuses (`needs-human` and its reason kinds, `human-review`, `failed`) are defined in [GLOSSARY.md](../../GLOSSARY.md).

What happens when a result is still invalid after the resume (implementation, correction and review each end differently, and nothing from the damaged block is used) is in [run-lifecycle.md](../../docs/coordinator/run-lifecycle.md#continuation-after-a-missing-result).

## Check output paths (all model phases)

Implementation, correction and review direct temporary logs and redirected check output to the existing task-owned `$TMPDIR`, outside the repository. A growing in-tree `acceptance.log` changed the ambient coordinator identity during #212 recovery fixtures. The fixtures now supply a stable identity; production identity capture still includes untracked files. This guidance also keeps check output from changing the tree under inspection. No mount or prompt argument is added.

## correction.md

Correction wraps findings in `<findings>` as data and shares the
implementation result shape.

## architecture-review.md

The architecture-review variant of Explore has no upstream Sandcastle counterpart; it is a deviation from the upstream
templates and from `exploration.md` (#894). `explore-prompt-selection.ts` chooses it only for a request issue whose
provenance footer carries both ``Filed by factory_ops job `<name>` `` and ``Explore prompt: `architecture-review` ``. Any
other `Explore prompt:` entry, including a repeated or malformed one or that entry without the `Filed by` entry, runs
`exploration.md` and the published report carries a note saying so.

It differs from `exploration.md` as follows:

- The task is a repository-wide search for deepening opportunities. It embeds the codebase-design vocabulary (with a
  provenance line giving the copy date), because the sandbox cannot load skills, and the bar for a strong candidate:
  evidence of cost (behavioural churn or friction seen in the code), the deletion test and a named payoff. It sets a
  reading floor, three tiers (Strong, Worth exploring, Speculative) and a limit of two strong candidates. The floor and
  the `inconclusive` rule are defined under **Areas examined** in [GLOSSARY.md](../../GLOSSARY.md) (#943).
- Earlier proposals and recently examined areas come from the review issue body each time; the prompt lists none.
- The repository is read-only: no experiments, tests, package installs or network.
- The delivery rule does not forbid tickets outright: the agent still creates none, and is told the host files each
  entry of `candidates` as its own issue (#896). `exploration.md` keeps "no new tickets".
- The result adds two members to Explore's (#895, `architecture-review-result.ts`): `candidates`, the grilling briefs
  of the strong candidates, and `areasExamined`, which a review result must fill (a deadline draft may omit it; its
  candidates are still checked). `findings` only names the candidates, ideas ranked Worth exploring or Speculative stay
  in `solutions`. The provider schema of every exploration carries both members as nullable; `exploration.md` does
  not mention them, and an ordinary run drops them.
- A review gives no verdict: `verdict`, `verdictReason` and `keyPoints` are dropped if it returns them.

The input blocks and the linked-context, evidence and draft paragraphs are `exploration.md`'s word for word
(`explore-architecture-review.test.ts` holds them equal). The deadline, context envelope, linked-context loading and
report-size limit are the host's and do not depend on the prompt.

## exploration.md

Explore has no upstream Sandcastle counterpart. It uses the same native prompt-file substitution,
task sandbox, source Git guard, private evidence capture and bounded continuation mechanism.
The prompt asks for autonomous investigation, competing explanations, qualified findings and a
self-contained report. It permits disposable experimental edits and forbids delivered changes,
commits and GitHub actions. The runner rejects recorded commits or a moved HEAD, and the run keeps its repository and
worktree, with nothing from them delivered ([sandbox-boundaries.md](../../docs/coordinator/sandbox-boundaries.md#repositories-and-sandboxes)). Explore does not require a clean worktree
after the investigation and never changes labels. Full originating issue metadata, body and all
comments are prompt arguments; none is interpolated into a shell command.
The `linkedContext` argument adds bounded first-hop GitHub issue/document reads plus explicit
inaccessible and omitted reference records (#137). Linked context has its own count/byte budget
and cannot replace the complete originating discussion. When linked references exist, the prompt forbids further external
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

Questions (#1080): the prompt reserves a question for something the owner must decide (scope, priority, trade-offs, policy).
The Verdict section says a fact that reading or searching this repository at the starting revision can establish is
established with a file and line citation, and the verdict is chosen from the answer; a verdict is never a request
for the operator to verify it. The six values are defined in `GLOSSARY.md` and the prompt; a test checks the prompt offers each one, and the retired `needs-a-human` still renders for saved results. A fact only partly checked is reported as unverified in `limitations` and does not settle
the verdict. `checksNotRun` keeps only what the sandbox cannot do; reading this repository is never one of them.
`explore-outcomes.test.ts` checks that each value is offered.

Deviation (#22): `correction.md` has no Sandcastle counterpart, and its findings now carry a coordinator-verified
label per finding: `[introduced]`, `[pre-existing]`, `[unknown]` (check failures, attributed by re-running the checks on
the starting commit; see `check-attribution.ts`) or `[hook gate]` (a hook the model's commits skipped). The Blocking
findings section gained a short legend telling the model to fix introduced, unknown and hook-gate findings and to leave
pre-existing ones alone. Only an `introduced` failure or a hook-gate failure triggers correction; once it does, every labelled
finding reaches the prompt, so the legend covers `[unknown]` ones that ride along (see
[run-lifecycle.md](../../docs/coordinator/run-lifecycle.md#correction)). The labels are part of the `findings` argument, so no new template argument was added. The
model's own claims never decide a label.

## Prompt trim (#1185)

- `{{prTemplate}}` carries `pr-template.md`'s three headings, the "pick the smallest view" rule and a one-line list of views, not its sketch examples or source comment (`factoryPrTemplate`).
- `implementation.md` and `correction.md` take their setup and hook rules from `workspace-rules.md` through `{{workspaceRules}}`, so the two cannot differ. It also carries the branch rule (#675): commit only on the current branch, never create, switch or delete branches or tags, ignore branch names in issue text. It also tells the model that `sed` in its shell is GNU `sed` (the model and review sandboxes get Homebrew's `gnubin` first on `PATH`), that the other tools are BSD, that checks use the Mac's own `sed` so a committed script must not use `sed -i`, and that a failing `sed --version` means GNU `sed` is missing and the BSD form `sed -i '' -E` applies.
- `exploration.md` takes its linked-context and draft paragraphs from `exploration-linked-context.md` and `exploration-drafts.md`, only when the run has linked references or a draft directory.
- Step 3 of `implementation.md` and `correction.md` end on a checkable criterion; Explore stops when every competing explanation has a cited observation or a named reason it could not be tested.

## Explore prompt dedupe (#1268, 2026-12-19)

`exploration.md` is reordered and shortened (11,521 to about 10,700 characters rendered, ordinary run with evidence and draft directories); `architecture-review.md` shares only the evidence paragraph, and the shared draft paragraph is `exploration-drafts.md`. The result schema is unchanged. A reading of the file, not yet compared on live runs.

- Order is Investigate, Save evidence, the draft paragraph, then Report (publication line, field list), then Verdict, then the example. The `verdict` bullet is now a Verdict section with the six values as a flat list; `explore-outcomes.test.ts` reads that section in place of the old bullet.
- Each rule once: the evidence-fidelity rule (inline commands, results, snippets; artifact paths only as extra) is one sentence under Report, replacing the evidence paragraph, three field texts and the closing "never substitute a private artifact path" line. Two different rules stay apart: save evidence before another expensive experiment (evidence paragraph) and save a draft before it (`exploration-drafts.md`, the deadline protection). The question rule (recommended answer, reason, confidence) is in `keyPoints` only; `nextAction` asks for concrete questions, or what makes there be none. "Settle repository-checkable facts first" is said once, in Verdict; "when part is already done" stays with its two verdicts, `needs-decision` and `stale`.
- `checksNotRun`: the four `kind` values and their meaning are one list. The bounds (10 checks, 2,000 characters) stay in the prose although `result-schema.ts` also enforces them, because `prompts.test.ts` ("states the checksNotRun bounds") pins them.
- Cut: "Exhaustive proof and reproduction are not required" (it weakened the "Done when" criterion), "Do not wait for interactive answers", "These are findings, not claims of a delivered fix", "An exhaustive command recorder is not required". The publication paragraph leads with "put your findings in the result; the host publishes the report".
- Defined once: baseline, hypothesis, experiment; "falsify" replaces "cited observation for or against".
- Shapes: the final output is the `report` member (Report); a draft is the same object without the wrapper (`exploration-drafts.md`); the example is "the report object itself".
- The example's verdict is `needs-info`, not `needs-decision`, to fit an `inconclusive` result.
- Loophole pass (2026-12-19, owner comment on #1270): "Treat the first plausible explanation as a hypothesis, and falsify it before you accept it" replaces the tacked-on clause and sits beside the "Done when" criterion, which now needs a cited observation (read or run, not the issue's own claim) or a concrete blocker (the command tried and its output, or the access missing). Competing explanations include one the issue does not propose. Only a blocker or the budget ends the run early. `reproduction` names the blocker of a failed attempt instead of "impractical". `needs-info` follows a repository search, `blocked` names what it waits on, `needs-decision` is for a choice and not an unfinished investigation, and a command runnable in the sandbox is run, not listed in `checksNotRun`. Not yet tested on live runs.
- `architecture-review.md`: the evidence paragraph is the same text as `exploration.md`'s (a test holds the line equal); its duplicate "Do not wait for interactive answers" is cut.

## The pull request review prompts (`pr-review.md`, `pr-review-list.md`, `pr-review-settle.md`, `pr-review-fix.md`, `pr-review-repair.md`)

`--review-pr` and a review asked for with `agent:review` run up to four turns of one session ([ADR 0019](../../docs/adr/0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)). The implement run's review uses the same turn code with its own prompts (below).

- `pr-review.md` is the first turn: one page, no result schema and no mention of a result format or of fixing. It takes `{{request}}`, `{{discussion}}`, `{{currentPrTitle}}`, `{{currentPrBody}}`, `{{baseCommit}}` (the merge-base with the pull request's target branch) and, last, `{{browserValidation}}`, empty unless the repository is opted in to browser validation. The browser text no longer names `details`, the audit or the result fields (see below). It also takes `{{checks}}`, the configured checks, which it says already passed on this commit.
- `pr-review-list.md` is the second turn, a resumed turn that asks for the findings already written as one `<factory-result>` block, with nothing new and no mention of fixing. No turn of the review has a result schema, so that every turn keeps the first turn's tool list and reads the prompt cache; one schema shared by every turn was rejected, because the first turn then named fewer known bugs ([ADR 0019](../../docs/adr/0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)); the result reader and the shape check hold the reply, and an unusable one gets the one correction turn. It lists only what asks for a change or for a check by the owner (required or optional findings, and suspicions), and leaves out a note the review said needs no change; that note stays in the posted review text.
- `pr-review-settle.md` is the third turn, a resumed turn run only when the list holds a suspicion (a finding that is not `confirmed`) and at least 10 minutes remain. It gets only the suspicions, numbered from 1 in the form the fix prompt uses (`{{suspicions}}`, filled by the runner), and asks for one `settled` `<factory-result>` block with one outcome per number. Its reply is read under its own shape check (`pr-review-result.ts`), which refuses only a reply that is not readable JSON, has another `result`, or whose `outcomes` is not an array; a malformed answer is skipped on its own, so its suspicion stays unanswered and the valid answers count. It has no correction. `pr-review.md` also asks the first turn to treat as a suspicion anything the issue or description marks as not verified, when the change depends on it.
- `pr-review-fix.md` is the fourth turn, run only for a `confirmed` finding (from the list or the settle turn) and given only those, numbered. `{{confirmedFindings}}` and `{{checks}}` (the configured checks: this prompt and `pr-review-fix-description.md` run them before each commit, `implement-review-fix.md` once after the last fix) are filled by the runner (`prReviewFollowUp` in `prompts.ts`), because a resumed turn is not a Sandcastle prompt file. All three fix prompts (this one, `pr-review-fix-description.md` and `implement-review-fix.md`) tell the model to follow a procedure the repository documents for the kind of change instead of adding a test, and to re-run, after its last fix, any proof command whose result the description quotes (#1498). Here the review cannot edit the description, unless the text is still the factory's own (below); if the proof now fails, the fix that broke it is undone with a reverting commit and that finding is left `unresolved` with the reason, which the outcome list already accepts. A proof that already failed before the first fix is broken by no fix, so nothing is undone.
- `pr-review-fix-description.md` replaces `pr-review-fix.md` when the pull request is the factory's own and its text still has the hash the coordinator wrote in the footer (#1499, ADR 0019). It is the same prompt, plus the implement run's three description fields (`prSummary`, `prEvidence`, `prMergeDanger`) and `{{prTemplate}}`, and it asks for a quoted proof result that changed to be corrected there. A second fix after a retake (#1310) starts from the text the first one gave, in this prompt and the implement run's. A reply that breaks the text rules gets the one correction turn the implement run's gets, and then the old text stays. A pull request review never rewrites the text otherwise.
- `pr-review-repair.md` is a resumed turn of the fix turn's own session, sent at most once when the coordinator's checks failed on the fix commits because of them (#1273). `{{findings}}` is the failing checks' output. The reply is not read: the checks judge the commit. A repair that does not clear the failure gets no second turn: the coordinator steps back to the newest fix commit that passes (ADR 0019).
- What the first turn reads and posts: the review's `{{discussion}}` holds the comments of the issue and of the pull request, and the pull request's reviews, never the issue's own body, because `{{request}}` already shows it once. The body still goes through the trust filter, so an untrusted author's body is dropped and reported as before; with no comment anywhere the section reads "No further discussion recorded." The posted review is the first turn's final message only (the provider's `result` event, read in `sandcastle-runner/final-message.ts`); the messages it sent while working stay in the run's diagnostics, and a first turn with no final message fails the phase. This holds for Claude and Codex. `implement-review-list.md` takes the same discussion.

## Explore issue data

`<issue-data>` holds `{{issueDetails}}` then `{{request}}`. `issueDetails` is an allowlist (`issue-details.ts`): number, title, state, label names, author login and association, created and updated dates, `html_url`. The body is left to `{{request}}` so it shows once, and the REST URL, node id, avatar and reaction fields are dropped. The 64 KiB input envelope in `explore/investigation.ts` counts that rendered summary, not the REST payload.

## The implement run's review prompts (`implement-review-list.md`, `implement-review-check.md`, `implement-review-findings.md`, `implement-review-fix.md`)

#1292, [ADR 0021](../../docs/adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md). They replace `review.md` (22,000 characters, with the audit, criteria and evidence levels). The implement run's review asks whether everything the issue asked for is there; the pull request review still asks how the change could break.

- `implement-review-list.md` is the first turn, with no result schema: the issue and its discussion, then the instruction to list every point, quoting its words. It holds no diff command and no description. The check prompt's text and this one are the texts that were tried on real pull requests ([ADR 0021](../../docs/adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)); check a wording change with a replay.
- `implement-review-check.md` is a resumed turn: `git diff {{baseCommit}}...HEAD`, the configured `{{checks}}` already passed, the instruction to try to show each point is not met, the pull request description as the author's claims, and last `{{browserValidation}}`. It does not say CI runs the full suite, because not every repository's does.
- `implement-review-findings.md` is the pull request review's list prompt plus `{{standardsReview}}`. A finding is something to change on this branch, or something the owner must check before merging; a point the reviewer could not settle is a finding only when it can be checked before merging; anything else stays in the text as a note for the owner (the order of the work, how commits are split, a step the issue leaves for after the merge or deployment). A breach that is a finding is a confirmed `required` `standards` finding, a smell marked **fix** a confirmed `optional` one, and a smell marked **leave** is left out.
- `implement-review-fix.md` is the pull request review's fix prompt with four changes: the checks run once after the last fix (the third change, below), the turn may return `prSummary`, `prEvidence` and `prMergeDanger` (all or none, with `{{prTemplate}}`), a standards finding the code does not bear out is left unresolved with the reason, and each check runs unpiped with its exit code printed (the fourth change, below). When a re-run proof's quoted result changed, the turn corrects it through those fields; if the proof now fails, it undoes the fix that broke it with a reverting commit and leaves that finding unresolved with the reason (#1498). It also says setup already ran and hooks stay on. There is no settle turn and no repair. The third change (#1452): unlike the pull request review's fix prompts, it runs only the focused tests before each commit and the configured checks once after the last fix: the coordinator's final checks gate its commits and it has no step-back (ADR 0021, decision 5), so repeated full checks only cost time, and one run hit its deadline in them. The whole turn gets at most two repair attempts when those final checks fail, and a repair or revert committed after the proof re-run re-runs the quoted proofs, so the description does not quote a result from before them. The pull request review's prompts keep the configured checks before each commit, because the coordinator steps back to the newest commit that passes (ADR 0019) and unchecked commits in between could lose good fixes. The two differ here on purpose. The fourth change (#1583): the prompt tells the turn to run each check as its own command, with its output sent to a file under `$TMPDIR` and the command not piped, and to print its exit code straight after it and read the file when the code is not 0. Piped through `| tail`, a check's exit code became `tail`'s, so a failed check looked like a pass in two runs. The pull request review's fix prompts do not say this: the evidence covered only the implement run's fix turn.
- `review-browser.md` and `review-browser-unavailable.md` no longer mention the audit, criteria or result fields; a point that needs the browser and could not be settled is reported as such. Both reviews share this wording. `review-browser.md` also says the harness places the screenshots in the pull request body, gives the evidence ladder, asks for `screenshotEvidence` in the result that lists the findings (`pr-review-list.md` and `implement-review-findings.md` carry it as a nullable member) and calls fixture data written only to flatter a screenshot a finding (#1317). When the diff base is served beside the head it adds a `{{beforeNotice}}` bullet: best-effort "before" screenshots at 390 px, named `before--<state>--390.png`, for changed routes that exist at the base, never a finding when absent (#1322). It names ordinary screenshots `after--<state>--<width>.png`, one per capture width, matching the "before" name (#1415). It also has every page opened in dark, and the affected states captured in light when the change touches theme code or the issue asks for light, because the allowlisted repositories' screenshot rules ask for dark (#1343).
- `review-browser.md` says "Use synthetic data only" in place of "Use only these fixtures", asks for the changed visible states to be named before the first screenshot and tried with awkward data, and gives one commit-or-fake rule: ordinary sample data goes in a fix commit, awkward-data probes and states the fixtures cannot hold are faked in `$TMPDIR` and never committed. A made-up state's screenshot ends its state name in `-synthetic`; the rung stays one of the three (#1294). `implementation-no-browser.md` also asks for a state the fixture server cannot yet show, with plausible but awkward data (#1294).
- `standards-review.md` is the standards review's own session, before the first turn ([ADR 0020](../../docs/adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md)). It takes `{{baseCommit}}` and `{{repositoryNotice}}`: one line when the repository has no `CODING_STANDARDS.md`, and, when the repository is on the browser validation allowlist, a notice that this run's browser review takes the screenshots after the session and judges them, so a screenshot rule is reported as "judged later in this run" while the rest of the rules are still judged; with no standards file there are no rules to judge, so only the one line applies (#1349). Any other repository's prompt is unchanged. It holds the only copy of the smell list. Step 6 lists only problems that no other step reported and no written rule settles, unclear rules included, each with its file and line, its cost and the standard the reviewer would write, or "none" (#1361). Apart from step 6, reworded since, it is the tested version; keep its wording.

## The retake prompt (`pr-review-retake.md`, #1310)

After a review's fix turn and its checks, when the fix commits changed a UI path of a browser review's target, the runner resumes the review's session with `pr-review-retake.md`. It lists the fixed findings under their fix numbers, the fresh screenshot directory and the filenames the retake must produce (the "after" names of the newest complete set; "before" screenshots are carried over), and tells the reviewer to change nothing in the repository. The reply has the fix turn's shape, read as: `fixed` means the problem is gone, or is one no screenshot can show (a backend bug, say), and `unresolved` means it is still visible. It is a `<factory-result>` block. See [browser-validation.md](../../docs/coordinator/browser-validation.md#retaking-screenshots-after-a-fix). `pr-review.md` and `implement-review-check.md` also tell the reviewer that a problem only a title or description edit could resolve is optional, screenshots excepted.
