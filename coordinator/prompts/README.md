# Phase prompts

Templates are Sandcastle 0.14.0 native prompt files (`promptFile` plus `promptArgs`). Arguments are
substituted once and never expanded or executed (validated in `native-templating.test.ts`). Templates
contain no `!` shell blocks. Sandcastle does not expand `@file` itself, so standards files are named in
conditional prose.

`implementation.md` derives from `sequential-reviewer/implement-prompt.md`. `correction.md` has no Sandcastle counterpart. `review.md`, which derived from `sequential-reviewer/review-prompt.md`, was removed in #1292; its deviations below are history.

## Issue images

`implementation.md`, `review.md` and `correction.md` take `{{issueImages}}` straight after `</task-request>`: empty for an issue without images, so that prompt is unchanged, otherwise the files of the run's inputs folder and the images that could not be downloaded ([issue-images.md](../../docs/coordinator/issue-images.md)).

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
- Added `prTitle`, `prSummary`, `prEvidence` and `prMergeDanger` to successful implementation results, with the pinned `/pr` template as `{{prTemplate}}`. The three strings are one per template section; the coordinator writes the headings and renders the body (`pull-request-text.ts`), and takes the first line of a multi-line title. The title follows the source repository's own title or commit-subject convention; the coordinator does not check it against this coordinator repo's format, but a target's `commit-msg` hook that rejects it ends the run `needs-human` with `invalid-pr-title` before the draft is created. PR text that is still unusable after one correction turn (the validation error, sent in the same session; see "Continuation prompts") ends the run `needs-human` with the `invalid-pr-text` reason kind before creating a draft (a reviewer's, `failed` with the same kind); it is a mechanical error in the model's own text, not a question. `prSummary` must contain a fenced sketch (a ``` block, opened, non-empty and closed by a fence at least as long, since an unclosed fence swallows the rest of the body on GitHub); prose alone gets the same correction turn and then `invalid-pr-text`. The `implemented` example in "Done" carries all four fields, its `prSummary` with a fence, and `sandcastle-runner-prompt-examples.test.mjs` runs each phase prompt's result example through the real runner and the engine, so an example the engine would reject fails a test.
- The pinned `/pr` template's closing-keyword sentence is replaced in `{{prTemplate}}` by `FACTORY_CLOSING_SENTENCE` (`factoryPrTemplate` in `prompts.ts`): the coordinator's footer owns closure, and other issue mentions use `Refs #N` or `Part of #N`. Issue references stay optional. The template file keeps its sentence for this repository's human and agent PR authors. The same replacement applies in `review.md`.
- Step 3 uses the reviewer's `red` term ("a behaviour change starts red") in place of Sandcastle's RGR wording.
- Dropped "Pull in the parent PRD".
- Step 6 is "Report", not "Close"; `{{CLOSE_TASK_COMMAND}}` is replaced by `{{closeStep}}`, defined once as `CLOSE_STEP` in `prompts.ts`: record the summary in the result's `summary`; the coordinator posts the issue report. The no push, merge, close or comment rule is stated once, under Rules.
- Workflow rewritten (#1246): Explore reads all of `CODING_STANDARDS.md` and `AGENTS.md` or `CLAUDE.md` where they exist, not "the relevant ones"; Plan says to leave unrelated code and comments as they are, in place of "as small as possible"; Verify runs the tests for everything touched before the configured checks; Commit is one commit in the repository's own format with finished code only; the stuck rule is stated once after the steps (commit what you have, even unfinished, then report a blocker, or ask a question with the blocker as context). Rules keep the `$TMPDIR` rule, the publication rule and `{{workspaceRules}}`.
- "Done" `<promise>COMPLETE</promise>` replaced by one result, the `report` member of the final output the provider's result schema describes (#865)
  (`implemented` with summary/choices, `blocked` with blocker, or `question` with questions and an optional blocker).
  `blocked` (the model could not proceed) and `question` (a human decision is needed) are exclusive; when both apply,
  the model asks the question and gives the blocker as context. `correction.md` offers the same three results.
- Explore names `AGENTS.md`, `CLAUDE.md`, `CODING_STANDARDS.md`, the glossary and ADRs (see the workflow entry above).
- Added a `{{noBrowserNotice}}` argument after `{{prTemplate}}` (#1015). It is empty except for a repository on the browser validation allowlist, where the coordinator fills it from `implementation-no-browser.md`: the phase has no browser, and required screenshots are written as pending review.
- Added a `{{setupNotice}}` argument to `exploration.md` and `architecture-review.md`. It is empty unless the target's setup ran in the Explore sandbox, where it says the workspace was set up and not to re-run dependency installs (#1087).

## Deviations from the Sandcastle text (review.md)

- Stage 4 carries the same branch rule as `workspace-rules.md` (#675), in one sentence, because review does not take `{{workspaceRules}}`.
- Directs the reviewer to use coordinator-supplied GitHub context rather than run GitHub commands in the sandbox.
- `!` branch diff and commit log replaced by instructions to run `git diff` / `git log` from the starting
  commit; `{{BRANCH}}` / `{{TARGET_BRANCH}}` replaced by task args.
- Added the task request and issue discussion as data blocks.
- `@.sandcastle/CODING_STANDARDS.md` replaced by conditional prose naming CODING_STANDARDS.md, AGENTS.md,
  CLAUDE.md, GLOSSARY and ADRs when present.
- Dropped the TypeScript-specific "`any` types" wording.
- "Preserve functionality" (adaptation): scoped to behavior the request or a concrete finding from the SPEC,
  CORRECTNESS and STANDARDS stages does not require changing; it now sits in the FIX AND VERIFY stage.
- "Run tests and type checking" replaced by the `{{checks}}` from the source repository's `.factory.json`.
- No push or pull-request changes; no uncommitted changes; may ask a question or report a blocker.
- `<promise>COMPLETE</promise>` replaced by one result in the final output's `report` member (`reviewed`, `question` or `blocked`).
- The review prompt shows the pull request's title and body in both flows (`--review-pr` as read; the implement flow from the implementation's `prTitle` and `prBody` with the footer rendered as published, `reviewPullRequest` in `phase-execution.ts`), framed as the PR author's unverified claims, not evidence: the reviewer checks each against the diff, tests and check results and flags unconfirmed ones under "Check before merging". The Summary sketch counts as a claim: the reviewer checks that each call, file, state or step it shows matches the diff, and corrects it in `prSummary` (#1078). A wrong claim in the body is corrected in `prSummary`, `prEvidence` and `prMergeDanger` whether or not the review changed the branch, recorded in `audit.claims` as `refuted`, never left as a `partial` criterion or optional finding. The fields replace the whole body, so the reviewer copies every correct part over unchanged. On a pull request the factory does not own, the coordinator's comment notes that the corrected body was not applied (#1226).
- A reviewer commit, or a correction of a wrong body claim on an unchanged head, includes updated `prSummary`, `prEvidence` and `prMergeDanger` (all three or none), rendered into the body by the coordinator. The implementation owns the read-only PR title, and the reviewer flags a wrong title under "Check before merging" in `summary`. The coordinator updates the footer's `Head`; model-written text cannot contain coordinator markers or GitHub closing directives. A reviewer's `prSummary` needs the same fenced sketch. Reviewer text that is still invalid after the correction turn, with a commit, ends `failed` (`invalid-pr-text`, a factory fault) before publication.
- Added to the SPEC stage: criteria that claim something about the whole repository (uniqueness, "only", "every", "no other") are checked by a search of the whole repository at the head under review, and the search and its result are cited as the evidence (#1123).
- Added to the pull request claims check: names, files, test counts and behaviour in the body are claims to confirm, and a wrong claim is fixed in the body or the code (#1123).
- Added to the CORRECTNESS stage: docs and comments the diff touches, or that name a symbol it renames or removes, are checked for stale names, with a whole-repository search for the old name as evidence (#1123).
- Review criteria gain an `unverified` level with a `barrier` (`sandbox`, `human-step` or `input`) and a `command`, and the prompt says to use it, not `partial`, when the reviewer could not run or reach something (#1214).
- Added to the report's `details` description: the whole-repository search for a repository-wide criterion and each pull request body claim checked are recorded under `details` Spec, with their results (#1123).
- Single-pass restructure (experiment context #44): the Sandcastle process (understand,
  improve, check correctness, balance, standards, preserve) is reordered into stages in one model call and one
  context (since split further, see the next entry): SPEC (each acceptance criterion against code and tests, with evidence
  labelled `tested`, `inferred`, `partial`, `missing` or `wrong`, plus negative cases and scope creep), STANDARDS (repo
  rules, correctness, security, and tests where appropriate), SIMPLIFICATION (the original clarity bullets and balance
  warnings, kept verbatim), and FIX AND VERIFY. The earlier stages record findings and make no edits; the last fixes or declines each,
  runs the checks once and commits. The review is not repeated after fixes. Reason: the simplification-only framing
  let a reviewer refactor the diff's own code without testing the acceptance criteria against it. This is not a
  multi-agent review: no subagents, no second model call, no new semantic gate.
- Standards split from correctness, plus a code-smell baseline: the single-pass review has
  four stages, SPEC, CORRECTNESS, STANDARDS, and FIX AND VERIFY; stages 1 to 3 only read and record findings. The SIMPLIFICATION stage was
  dropped when the standards review took over the smells (#1245); Tangled Flow and Redundant Code in `standards-review.md` cover the parts of it the smell list lacked.
  CORRECTNESS takes the correctness, security and test-presence bullets that STANDARDS carried, wording unchanged. STANDARDS
  keeps the repository-standards bullet (CODING_STANDARDS.md, AGENTS.md or CLAUDE.md, GLOSSARY, ADRs) and adds a short
  baseline of named code smells drawn from Fowler's code-smell catalogue; the list now lives only in `standards-review.md` (#1245). Message Chains and Refused Bequest are left out: typical targets have little inheritance or call-chaining, and a
  short list keeps reviewers focused. Smells are
  judgement calls that yield to the repository's own rules and to tooling. The baseline lives in the prompt, not in this
  repository's CODING_STANDARDS.md, because the factory reviews other repositories too. The review details have a
  `Correctness` section. Still one model call, no subagents.
- Red tests, listed findings and cited standards (from the #78 runs on PR #85): a test counts
  as evidence (`tested`) only when the reviewer has seen it fail without the change (revert or mutate the code under test,
  run the test, restore); a new test that also passes on the base is a finding, and the criterion is `inferred`. Every stage
  ends with its findings, each with `file:line`, or "none" and what was checked; findings are listed whether or not stage 4
  fixes them, and `details` carries them all with `file:line`. Each STANDARDS finding cites the repository rule
  (file and line) or names the smell from the baseline. The preamble also says the run is unattended and the reviewer must continue through every stage and finish with the result as the final output (in the #78 dogfood run the reviewer ended its turn with an interim message at the stage 4/5 boundary, leaving no result). Reason: one review stopped after noticing a test that passed on the
  old code, and the rescue review missed that gap and reported "no violations or smells" without naming anything checked.
  Still one model call, no subagents, no new gate.
- The prompt asks for two JSON strings in a `reviewed` result. The review summary (`summary`) opens with whether code changed and the fix count, gives one plain sentence per fix, and lists every unresolved, declined or weakly verified concern under "Check before merging", including material criteria marked `partial` and material `inferred` criteria no test can reach, each with the specific barrier named (#982). It omits source locations, passing criteria, command lists and commit IDs. It has no character limit.
- The review details (`details`) carry `Spec`, `Correctness` and `Standards`, with evidence and check commands and results. Each finding appears once, with `file:line` and its fixed, declined or unresolved status. A section without findings says "none" and what was checked.
- Correctness traces each value whose meaning changes through its producers and every repository reader, reporting `handles it`, `unaffected` or `mishandles` in a short `details` table, or "none" and what was checked. Of the trace rows only `mishandles` rows become findings; the stage's other correctness findings are unaffected (#780).
- The run-it-alone rule is stated once, in stage 1 beside the definition of `red`: each command the reviewer cites runs on its own, with no pipe, chain or loop, because the coordinator matches it to its command record and a pipeline reports the last command's exit code; it covers the stage 4 checks. `redRun` says only what it holds (#1257).
- The comment shows what a person must act on under "Check before merging" and moves how the review was carried out (downgrades, deferrals, test-file and most audit flags) into a collapsed "Review process flags (n)" section before the standards review (#1257).
- One finding bar, stated once in `review.md`'s preamble, applies to stages 1 to 3: every finding is concrete, and uncertainty about whether something is a defect goes to "Check before merging" without a code change (#780). A behavior known to be untested is not uncertain (#982): a material `inferred` criterion is a missing-test finding, and stage 4 adds a test through the module's interface that is seen to fail without the change. Only when no test can reach it does it go to "Check before merging", with the specific barrier named; a bare "no test covers this" does not qualify.
- An unresolved confirmed correctness finding is returned in `findings` as `required` and `unresolved`, with the `reviewed` result. `blocked` is only for a review that could not be done. Only a material ambiguity, which a human must decide, uses the `question` result; when both apply, the reviewer asks the question. Include both review fields when there are findings to report. The coordinator accepts both fields as optional for every result.
- The `--review-pr` title and body are passed separately from discussion (`readDiscussion` still reads comments
  and reviews only), preserving the distinction between PR metadata and human discussion.

- Review emission guidance carries a complete illustrative final output. Before #865 it also carried `JSON.stringify` / `JSON.parse` serialization instructions for the `<factory-result>` envelope; the provider's result schema now fixes the syntax, so they were dropped (acceptance rules unchanged).
- Browser validation (#482): `review.md` carries a `{{browserValidation}}` argument after the branch diff. It is empty except in an opted-in review, standalone or inside an implementation run (#483) ([browser-validation.md](../../docs/coordinator/browser-validation.md)), so other reviews do not mention a browser. The coordinator fills it from `review-browser.md`, or from `review-browser-unavailable.md` with the primary startup error when the browser cannot start. When the change touches the allowlist entry's `uiPaths`, `review-browser.md` opens with the notice that screenshots are required and the matched paths (#1017, `visual-evidence.ts`). The Correction turn that asks for missing screenshots (#1018) is worded there too. Both have no upstream counterpart and are not phase templates: `browser-guidance.ts` substitutes their placeholders, because Sandcastle substitutes a prompt argument once. The prompt asks the reviewer to drive the changed flow as a user would, to find elements by user-facing locators, to listen to `console` and `pageerror` from the first navigation and report every error and warning under Correctness (#258 review: a React duplicate-key error went unseen), and to take capture widths from the testing docs the repository's `AGENTS.md` points to, defaulting to 390 and 1440 pixels; the width clause is defined once, as `CAPTURE_WIDTHS` in `visual-evidence.ts`, and interpolated into this prompt and the Correction turn. Browser evidence and limitations go in `details`. An unverified material criterion uses the `blocked` result, with the criterion and the missing evidence as the `blocker`.
- Enforcement (#1092): a `criteria` entry carries `redRun` (command, failing exit status, what was reverted or mutated), and the result lists `testFilesRead`. The coordinator checks `redRun` against the model's own command record (the same command failing, then passing; an unavailable record proves nothing), downgrades a `tested` criterion it cannot prove red to `inferred`, flags an `inferred` reason that only says no test exists, flags a review with 0 fixes and every criterion `inferred`, and flags a review that read no test files over a diff that has some. The check cannot verify that the change was reverted, because a revert made with the Edit tool is invisible to the command record: a `tested` criterion that stays `tested` has a matching failing-then-passing command, not a verified revert. Flags are warnings in the review comment, not blocks. The prompt tells the reviewer to read the full diff with no pathspec exclusion or `head`/`tail`.
- Each rule is stated once: the pull request text rules sit in their own section, and the result's shape is left to the result schema, apart from the `question` and `blocked` shapes and one complete `reviewed` example. The text fields are required after any reviewer commit, because the coordinator refuses a commit without them.
- Standards review (#1245, [ADR 0020](../../docs/adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md)): `review.md` carries a `{{standardsReview}}` argument in place of the pasted `CODING_STANDARDS.md` (#984) and the smell list. The runner first runs `standards-review.md` in a fresh, read-only, prose session of its own and passes that session's final message, or a notice that no standards review is available. Stage 3 takes each breach as a `required` `standards` finding and checks it against the code; stage 4 fixes them last, with the smells marked **fix** in one separate commit. Smells are not findings, so they never hold the pull request. `standards-review.md` takes `{{baseCommit}}` and `{{repositoryNotice}}`, which the coordinator fills with one line when the repository has no `CODING_STANDARDS.md`. Keep its wording: it is the tested version, apart from the two smells added when the SIMPLIFICATION stage was dropped.

## Continuation prompts (no Sandcastle counterpart, #76, #103)

Every model phase passes its provider the phase's result schema on every turn (#865; see the "Result schema" section of [coordinator/README.md](../README.md#result-schema)), so a turn ends in a final JSON object whose `report` member is the result. The runner reads each turn into one of three outcomes: **missing** (no such object, and no `<factory-result>` block either), **invalid** (a result is present but its `report` is not an object or it is the wrong shape for the phase, or, for a turn read without a schema, a block whose content is not valid JSON or a turn with several blocks) or **valid**. When a turn is missing or invalid, the coordinator resumes
the model's own session once with a short follow-up, which the provider holds to the same schema. The texts live in `sandcastle-runner/agent-turns.ts` (`CONTINUATION_PROMPT`) and `agent-result-reading.ts` (`invalidResultPrompt`), not in a
template file, and are not templated. A **missing** result gets:

> You ended without a result. Finish the task and give exactly one result as your final output, in its `report` member.

An **invalid** result gets a short instruction to give one corrected result in the `report` member, with no repeated task work, and a complete illustrative review output with `summary` and `details`. The serialization guidance (`JSON.stringify`, a validated serialization, no XML field tags) is gone: the provider enforces the JSON syntax now, so only the content rules remain for the model to follow. The phase instructions govern required fields and allowed results. The follow-up preserves report content, verdict, questions and PR fields and forbids repeating task work or making new changes.

The prompt retains static validation feedback and the safe JSON trailing-content offsets (kept for a turn read without a schema). Parser errors that may quote output and unsupported model-supplied result values are replaced by bounded generic feedback in the instruction only. Exact original errors remain in `continuation.reason` and phase evidence (`resultRead`), along with full raw output. No suffix is normalized, no malformed result is accepted, and the one-turn limit is unchanged. Native Sandcastle output-helper integration (`Output.object`) stays out: its extraction is a tag read from stdout, not a provider schema, and its retry semantics differ from this reader.

### The correction turn (#864)

After the Continuation, a phase whose turn still has a failure the coordinator cannot normalize gets one more resumed turn, with its own budget: pull request text that breaks a rule, or a result still invalid after the Continuation. The text lives in `sandcastle-runner/correction-turn.ts`, not in a template file. For PR text it names the failing rule (coordinator-owned wording, never model text) and asks for one corrected result with the same result value and no new work; for an invalid result it is `invalidResultPrompt` again. A missing result is not corrected.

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
commits and GitHub actions. The runner rejects recorded commits or a moved HEAD and the coordinator
discards the experimental worktree. Explore does not require a clean worktree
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
for the operator to verify it. The six values are defined in `GLOSSARY.md` and the prompt; a test pins the wording, and the retired `needs-a-human` still renders for saved results. A fact only partly checked is reported as unverified in `limitations` and does not settle
the verdict. `checksNotRun` keeps only what the sandbox cannot do; reading this repository is never one of them.
`explore-outcomes.test.ts` pins the wording.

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
- `implementation.md` and `correction.md` take their setup and hook rules from `workspace-rules.md` through `{{workspaceRules}}`, so the two cannot differ. It also carries the branch rule (#675): commit only on the current branch, never create, switch or delete branches or tags, ignore branch names in issue text.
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

- `pr-review.md` is the first turn: one page, no result schema and no mention of a result format or of fixing. It takes `{{request}}`, `{{discussion}}`, `{{currentPrTitle}}`, `{{currentPrBody}}`, `{{baseCommit}}` (the merge-base with the pull request's target branch) and, last, `{{browserValidation}}`, empty unless the repository is opted in to browser validation. The browser text was written for `review.md`; it still names `details` and the audit, which this review has not. It also takes `{{checks}}`, the configured checks, which it says already passed on this commit.
- `pr-review-list.md` is the second turn, a resumed turn that asks for the findings already written as one `<factory-result>` block, with nothing new and no mention of fixing. The first turn was launched with no result schema and a resumed turn keeps its flags, so the reply is read by the existing result reader, not enforced by the provider. It lists only what asks for a change or for a check by the owner (required or optional findings, and suspicions), and leaves out a note the review said needs no change; that note stays in the posted review text.
- `pr-review-settle.md` is the third turn, a resumed turn run only when the list holds a suspicion (a finding that is not `confirmed`) and at least 10 minutes remain. It gets only the suspicions, numbered from 1 in the form the fix prompt uses (`{{suspicions}}`, filled by the runner), and asks for one `settled` `<factory-result>` block with one outcome per number. Its reply is read under its own shape check (`pr-review-result.ts`), which refuses only a reply that is not readable JSON, has another `result`, or whose `outcomes` is not an array; a malformed answer is skipped on its own, so its suspicion stays unanswered and the valid answers count. It has no correction. `pr-review.md` also asks the first turn to treat as a suspicion anything the issue or description marks as not verified, when the change depends on it.
- `pr-review-fix.md` is the fourth turn, run only for a `confirmed` finding (from the list or the settle turn) and given only those, numbered. `{{confirmedFindings}}` and `{{checks}}` (the configured checks to run before each commit) are filled by the runner (`prReviewFollowUp` in `prompts.ts`), because a resumed turn is not a Sandcastle prompt file.
- `pr-review-repair.md` is a resumed turn of the fix turn's own session, sent at most once when the coordinator's checks failed on the fix commits because of them (#1273). `{{findings}}` is the failing checks' output. The reply is not read: the checks judge the commit. A repair that does not clear the failure gets no second turn: the coordinator steps back to the newest fix commit that passes (ADR 0019).
- What the first turn reads and posts: the review's `{{discussion}}` holds the comments of the issue and of the pull request, and the pull request's reviews, never the issue's own body, because `{{request}}` already shows it once. The body still goes through the trust filter, so an untrusted author's body is dropped and reported as before; with no comment anywhere the section reads "No further discussion recorded." The posted review is the first turn's final message only (the provider's `result` event, read in `sandcastle-runner/final-message.ts`); the messages it sent while working stay in the run's diagnostics, and a first turn with no final message fails the phase. This holds for Claude and Codex. The in-run `review.md` takes the same discussion.

## Explore issue data

`<issue-data>` holds `{{issueDetails}}` then `{{request}}`. `issueDetails` is an allowlist (`issue-details.ts`): number, title, state, label names, author login and association, created and updated dates, `html_url`. The body is left to `{{request}}` so it shows once, and the REST URL, node id, avatar and reaction fields are dropped. The 64 KiB input envelope in `explore/investigation.ts` counts that rendered summary, not the REST payload.

## The implement run's review prompts (`implement-review-list.md`, `implement-review-check.md`, `implement-review-findings.md`, `implement-review-fix.md`)

#1292, [ADR 0021](../../docs/adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md). They replace `review.md` (22,000 characters, with the audit, criteria and evidence levels). The implement run's review asks whether everything the issue asked for is there; the pull request review still asks how the change could break.

- `implement-review-list.md` is the first turn, with no result schema: the issue and its discussion, then the instruction to list every point, quoting its words. It holds no diff command and no description. The check prompt's text and this one are the tested texts; keep their wording.
- `implement-review-check.md` is a resumed turn: `git diff {{baseCommit}}...HEAD`, the configured `{{checks}}` already passed, the instruction to try to show each point is not met, the pull request description as the author's claims, and last `{{browserValidation}}`. It does not say CI runs the full suite, because not every repository's does.
- `implement-review-findings.md` is the pull request review's list prompt plus `{{standardsReview}}`: a breach is a confirmed `required` `standards` finding, a smell marked **fix** a confirmed `optional` one, a smell marked **leave** is left out. A point no change on the branch can meet stays in the text and out of the findings.
- `implement-review-fix.md` is the pull request review's fix prompt with two changes: the turn may return `prSummary`, `prEvidence` and `prMergeDanger` (all or none, with `{{prTemplate}}`), and a standards finding the code does not bear out is left unresolved with the reason. There is no settle turn and no repair.
- `review-browser.md` and `review-browser-unavailable.md` no longer mention the audit, criteria or result fields; a point that needs the browser and could not be settled is reported as such. Both reviews share this wording.
