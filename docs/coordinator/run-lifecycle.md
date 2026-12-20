How a run moves through its phases, ends, publishes and recovers. End statuses, `needs-human` reason kinds and other run vocabulary are defined in [GLOSSARY.md](../../GLOSSARY.md); this file covers their mechanics.

## Phases and the engine seam

- `runTask` in `coordinator/engine.ts` depends on `phaseRunner.run(phase, context)`. The phases are implementation, checks, review and correction.
- `FixturePhaseRunner` (`coordinator/fixture-runner.ts`) answers phases from scripted outcomes. It needs no model, repository, GitHub or Sandcastle access.
- `SandcastlePhaseRunner` (`coordinator/sandcastle-runner.ts`) is the production seam. It uses Sandcastle's `createSandbox()` on a reusable worktree, explicit Codex calls, abort signals, logging and returned commit identities.
- Deterministic checks and the factory policy gates stay in the coordinator.

Model phases:

- Each implementation, review or correction invocation is a fresh Codex call.
- Implementations and corrections commit. The coordinator records the resulting Git head.
- Implementers may run the configured check commands before committing. The coordinator then runs those exact commands as the authoritative gate after implementation and after every correction.
- The reviewer may edit, add tests and commit, and never pushes. The runner rejects a dirty worktree after review. The coordinator re-checks and publishes the reviewer's commit.

Task files and pinned state:

- A Sandcastle task file has `id`, optional `title`, `request`, and `input`. `input.head` is a full Git object id when the run needs a source revision.
- State stores task identity as plain fields (head, title, request) with no content digests.
- The coordinator pins its own Git commit. When the checkout is dirty it also pins a SHA-256 digest of tracked changes and untracked file contents.
- Execution state records the runner, model, repository path, branch, and the exact check and setup commands with the commit they were read from.

The state directory holds run state and the lease; see [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).

## Direct implementation run

- `run --issue <number> --repo <checkout>` fetches the issue title, body and comments once on the host and builds the request in memory. It needs no task file.
- The coordinator resolves the repository's `main` tip at run start; that is the starting commit.
- The implementation branch derives from the task id (`factory/<task id>`) and cannot be overridden.
- Issue task ids are sanitized and shortened deterministically when needed.
- `--no-writers` runs the whole local workflow with no GitHub writes and gives the task a `-dry` id suffix.
- `--task <path>` runs a local task starting directly at implementation, adds no GitHub assumption, and cannot be combined with `--issue`.
- A direct issue run is also the source association for the `agent:in-progress` activity label: [issue-activity.md](issue-activity.md).

The model's view of the request:

- The issue's title, body and comments are its only view.
- The sandbox cannot read paths on the operator's machine (`~/…`, `/Users/…`). Put any template or file the run needs in the issue, a comment, or the repository.

Pull request text, with writers enabled:

- An `implemented` result includes a `prTitle` and three plain strings, `prSummary`, `prEvidence` and `prMergeDanger`, one per `/pr` template section. A reviewer's `reviewed` result that changes the branch carries the same three strings and no title.
- The coordinator renders the body (`coordinator/pull-request-text.ts`): it writes the `## Summary`, `## Evidence` and `## Merge Danger` headings, in that order, around the three strings, so no model text can supply, omit or reorder them. A reviewer that gives none of the three leaves the body as it was; one that gives some must give all.
- The coordinator normalizes what it safely can and records it in the history entry's result (`prTextNormalizations`): a multi-line `prTitle` keeps its first line, a field's own leading template heading is dropped, and a line that is an issue-closing directive (`close`, `fix` or `resolve` in any of GitHub's forms, then `#n` or `owner/repo#n`) is stripped. Issue references stay optional.
- What normalization cannot fix goes to the model once in the same session (the **correction turn**, below): a missing, non-string or empty field (including one left empty by stripping), a factory marker in a field, a template heading inside a field, a title that is empty, and a reviewer commit with no text on a run that publishes.
- If the correction turn does not fix it, the run ends `needs-human` (`invalid-pr-text`) with no draft pull request. A reviewer's unusable body ends `failed` (`invalid-pr-text`), a factory fault. `--no-writers` needs no PR text.
- The prompt asks the model to follow the repository's title convention; the coordinator hard-codes none.
- The coordinator owns the factory marker, the optional issue-closing directive and the commit footer; closure comes only from that footer.

## Check attribution

`runChecksAndAttribute({ head, baseCommit }, { runner })` in `coordinator/check-attribution.ts` takes the starting commit as `baseCommit`.

- It returns the checks result plus `failures: [{ check, finding, attribution }]`, with `reason` and `evidence` added for `unknown`.
- A failure is identified by its check name (`check-NN`, or `setup`).
- A check that passes at `head` is never re-run.
- When any check fails, the checks re-run once on the starting commit (memoized for the rest of the run) and each failure is labelled. Attribution values are defined in [GLOSSARY.md](../../GLOSSARY.md#phases-and-checks).
- A check that fails differently on the two commits is still `pre-existing`.
- Labels come from check results only, never from model text.
- A checks result is `passed` or `failed`. Any other result, at the head or on the baseline, is a runner bug: it is refused as malformed and the run ends `failed`.

Baseline run:

- It is the same checks phase (`context.baseline`, `context.head` = starting commit) in a throwaway worktree on a `<branch>-baseline` branch.
- It uses a checks sandbox with the same options, source-git guard and `/tmp` mount (`withBaselineChecks` in `coordinator/task-sandboxes.ts`).
- Afterwards the sandbox, worktree and branch are removed. The task workspace never moves.
- The fixture runner answers the baseline from its checks outcomes keyed by the starting commit.

Each `unknown` failure carries one `reason`:

| `reason`                | meaning                                                                                 | `evidence`                                                           |
| ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `baseline-error`        | the re-run on the starting commit threw                                                 | `{ commit, message }`                                                |
| `no-baseline`           | `head` is the starting commit, so there is nothing to compare with (e.g. `--review-pr`) | `{ commit }`                                                         |
| `baseline-setup-failed` | setup failed on the starting commit, so no check ran there                              | `{ commit, command, exitCode }` (or `timedOutAfterMs` for a timeout) |

Recording:

- Run state keeps attribution per check attempt (`checkAttempts[].attribution`, entries `{ check, attribution }`, plus `reason` and `evidence` for `unknown`) and the baseline outcome as `baselineChecks`.
- The ended-run report lists it under Verified facts in plain words, for example `` `npm run check` fails on 3333333. Whether this run broke it is unknown: setup failed on 1111111 (`npm ci` exited 1), so no check ran on the starting commit``.
- For `unknown`, the report states only what ran and never says main is red.

## Correction

Trigger:

- `correctionRequest` decides from the attributed checks result and the hook-gate result alone. It corrects when any failure is `introduced` or the hook gate failed.
- Correction runs after the initial implementation checks, final checks and a hook-gate rejection. A review's findings never start a correction: an unresolved one holds the pull request as a draft instead.
- Those three sites share `MAX_CORRECTION_CYCLES` (2), defined in `coordinator/check-correction.ts`, which `correctIfNeeded` there reads.

Prompt contract:

- Once correction triggers, every labelled finding goes to the correction prompt (see [prompts/README.md](../../coordinator/prompts/README.md)).
- The model fixes `introduced`, `unknown` and `[hook gate]` findings and leaves `pre-existing` ones alone.

Ending `checks-failed`:

- A run whose remaining check failures are only `pre-existing` or `unknown` ends `checks-failed`. It is not corrected, published or reviewed.
- With a mix, the introduced failures are corrected first. The run ends `checks-failed` if only the others remain.
- When every remaining failure is `pre-existing`, the ended-run report states that main is already red. It names the check, the starting commit and the failing names from the baseline, and says "No changes were published. Fix main, then re-run."
- The reason: name-level attribution can hide a new break inside an already-failing check, so a run does not proceed on top of one.
- A saved `checks-failed` state with correction budget left arises only from an operator abort at the failing check, since a fresh run corrects first.
- Every `checks-failed` end saves one reason kind in `reasonKind` when it ends (GLOSSARY.md, "checks-failed"): `pre-existing` or `setup-on-starting-commit` exactly when its facts give that retry basis, `correction-budget-spent` when the budget was spent, otherwise `unknown-failures`. `checksFailedKind` (`coordinator/checks-failed-kind.ts`) decides it from the same facts retry derived it from before kinds were saved.

Hook-gate failures:

- A hook-gate failure enters correction the same way.
- The run ends `needs-human` (`correction-exhausted`) once the shared budget is spent with the gate still failing.

## Review gate

The implement run's review is short turns of one session ([ADR 0021](../adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)): list the issue's points, check the change against them, findings, fix. Its `reviewed` result has the pull request review's shape (`prReview: true`): the text (the list followed by the check, in the comment's details) and findings with a severity, `confirmed` and a disposition, and no criteria or audit. A confirmed `required` finding left unresolved keeps the pull request a draft; an unconfirmed one is shown as suspected and never holds. A fix turn that fails still posts the review. A description the fix turn corrects is applied only with the fix commits it came with, and one that stays unusable after one correction keeps the old description and leaves the finding unresolved. The fix commits go through the final checks and correction. The paragraphs below describe the criteria and audit that records saved before #1292 still hold, and that the report and replay still read.

The reviewer returns `findings` and `criteria` as structured data in its `reviewed` result (`coordinator/review-findings.ts`, its evidence rules in `coordinator/review-evidence.ts`, its verdict and wording in `coordinator/review-gate.ts`; GLOSSARY.md, "Review finding" and "Disposition"). A result that breaks the rules (an unknown severity, disposition or evidence level, a `required` finding marked `declined`, a missing reason, `inferred` without a reason) is an invalid result, so it takes the `invalid-result` end below.

- The coordinator writes the review comment from that data in two places (`checkBeforeMergingParts`). Under "Check before merging", in the open: unresolved findings and unmet criteria, criteria that could not be verified, declined findings, the `refutedClaim` and `unresolvedDefect` audit flags, and, when a criterion is `inferred`, one line such as "2 of 3 criteria have no proven failing test"; with none of these, a plain "nothing to check" line. How the review was carried out goes in a collapsed `<details>` section titled `Review process flags (<count>)`, before the standards review's section: downgraded, deferred and barrier-less `inferred` criteria, the all-inferred and test-file lines, and every other audit flag, each worded as before. There is no section without such flags, and model text in it cannot close it early. Which reviews hold the pull request and the gate counts do not depend on the layout.
- Review flags are warnings in that comment and never hold the pull request. A `tested` criterion stays `tested` only when the review session's command record holds its `redRun` command failing and, later, the same command passing; the record is the model's own commands (`coordinator/model-commands.ts`), and the match is a heuristic check against that record, and it cannot verify that the change was reverted, because an Edit-tool revert is invisible to the command record. Otherwise, or when that record is unavailable, the criterion becomes `inferred` and the comment says `Downgraded from tested to inferred: <criterion> (<location>): <why>` in its "Review process flags" section. That section also carries `Flagged:` lines: no fixes with every criterion `inferred`, no test files recorded as read over a diff that has some, and an `inferred` criterion whose reason names no barrier. When the coordinator cannot list the diff's test files, a `Not checked: could not list the diff's test files` line replaces that check.
- The reviewed result also carries an `audit` (`coordinator/review-audit.ts`), required in a new result and read as absent in a record saved before it existed. Its fields: `commandsRun` (`{ command, result: passed|failed|error, output }`, at most 10 rows), `red` (`{ testFile, command, output }`, at most 10: the recorded command that showed an added test file fail without the change), `claims` (`{ claim, verdict: verified|refuted|unverifiable, evidence }`, at most 10, one per factual claim of the pull request body, evidence a `file:line` or a recorded command), `risks` (`{ risk, probe, outcome }`, at most 10, each naming a `file:line` in the diff, the probe a command in the review's command record: a `file:line` read is not a probe, and a risk with no recorded probe is a `couldNotRun` row naming the barrier), `defects` (`{ defect, status: fixed|unresolved, detail }`) and `couldNotRun` (`{ command, error }`, the exact error). A malformed audit, or more than 10 rows in a bounded list, is an invalid result with a specific error. The checks are flag-only: they never hold the pull request or change how the run ends. Each failed check is a `Flagged:` or `Not checked:` line (in the collapsed "Review process flags" section, except a refuted claim or an unresolved defect, which stay under "Check before merging") and a counted `reviewGate` field: no audit, a command absent from the review session's command record (`Not checked` when that record is unavailable), an empty `risks` table, an empty `claims` table when the pull request body has text, a `refuted` claim, an `unresolved` defect, each `couldNotRun` entry with its command and error, a row without its evidence or probe (or a risk naming no `file:line`, or whose probe is not a recorded command), a pull request body line marked not verified, assumed, unverified or untested that has neither a `risks` row with a recorded probe nor a `couldNotRun` row with a barrier, an added test file with neither a `red` row nor a `couldNotRun` row (a file `git diff -M` detects as a rename with unchanged assertions is a move and needs neither), and a `red` row whose recorded command did not fail. A command matches the record when, with whitespace collapsed and any leading `cd <dir> &&` removed, it equals a recorded command or a whole segment of one (split on `;`, `&&`, `||` and `|`, trailing redirections such as `2>&1` dropped), or is a prefix of whole words of one; a short recorded command, or part of a segment, does not vouch for a longer claim. A `red` row reads the recorded line's exit code only for the line's last segment, since any other segment can fail without the line failing and a failing line does not say which segment failed. Separators inside single or double quotes do not split a line, and a claim with unbalanced quotes is unrecorded. A `couldNotRun` row clears an added test file only when its command is a recorded run that failed; otherwise it is flagged as clearing nothing (still counted as `auditCouldNotRun`). A `red` row covers a test file only when its command names the file (path or basename), and a `couldNotRun` row covers only the files its command or error names. A result that lacks the `audit`, or that evidence for an added test file, is sent back once to the model in the same session through the review's one correction turn (`extraCorrection`), with a message naming what is missing; when pull request text or an invalid result takes that turn, the same message also names the audit gaps. If the reply still lacks it, the reply is accepted and each gap is flagged, and so is the first result when that turn fails (the CLI exits non-zero, times out or cannot resume) and left nothing on the branch; see "The correction turn" below. `reviewGate.repairs` counts the correction turns a review needed (not a resumed continuation), and the review replay report records them with the audit.
- A criterion the reviewer could not check is `unverified`, with a `barrier` and, for `sandbox`, the `command` it could not run. `assessReview` keeps a `sandbox` row only when the audit proves the attempt: a `couldNotRun` row for the same command (by the audit's command match) whose `error` says what blocked it, or a `commandsRun` row for it that `failed` or errored and whose `output` says so. What an environment block looks like is a dedicated pattern (`ENVIRONMENT_BLOCK` in `coordinator/review-evidence.ts`): permission denied, operation not permitted, `EPERM` or `EACCES`, command not found, a missing tool or credential, a network, DNS or connection failure, unauthorized, or the sandbox blocking it. The words `network` and `sandbox` alone are not enough, because a failing test's name can hold them. A failing test's output (`1 failing: expected 3 got 4`) or a reviewer's own `only skimmed it` is not one, so neither proves the row. This departs from the rule of issue #1214, which took any failed `commandsRun` row, or a `couldNotRun` error holding a word of the `inferred` barrier list, as proof: that proved a real test failure and missed `permission denied`. The coordinator marks a proven `sandbox` row `proven: true` on the saved criterion; the gate releases a `sandbox` row only with the mark, and a `proven` value in the reviewer's result is dropped. The hold decision reads the assessed criteria, the same ones the run state saves. An unproven `sandbox` row, or one with no barrier, an unknown barrier or no command, becomes `partial` and keeps its reason, with an `unproven` text saying why. `unverified` with a proven `sandbox` or with `human-step` does not hold the pull request; the comment lists it as `Could not verify (<barrier>)` after the unresolved and unmet lines. `input` (a source the issue names was unreadable) holds it. A saved `unverified` row with no `human-step` barrier and no `proven` `sandbox` mark holds on its own.
- Any `required` finding left `unresolved`, or any criterion at `partial`, `missing` or `wrong` (or `unverified` held as above), holds the pull request. The reviewer's commits are still pushed, the pull request body updated and the comment posted, but the pull request is not marked ready and the run ends `needs-human` (`unresolved-findings`). That adds `agent:needs-attention`. It applies to a standalone review and to the review phase of an implement run.
- The run record keeps `reviewGate`, with the findings and criteria themselves; the fields and their old-record defaults live in `coordinator/review-gate.ts`, one row each in the table below.

Each field of `reviewGate`, one row each:

| Field                      | Meaning                                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findings`                 | The findings the review submitted; `0` for a review with no findings, `null` (unknown, not zero) in a record saved before it was kept.                          |
| `fixed`                    | How many of them the review marked fixed; `0` for a review with no findings, `null` (unknown, not zero) in a record saved before it was kept.                   |
| `requiredUnresolved`       | Required findings left unresolved.                                                                                                                              |
| `optionalDeclined`         | Optional findings the review declined.                                                                                                                          |
| `inferredDeferred`         | `inferred` criteria deferred.                                                                                                                                   |
| `downgradedTested`         | `tested` criteria downgraded for want of a proven red run.                                                                                                      |
| `unnamedBarriers`          | `inferred` criteria whose reason names no barrier.                                                                                                              |
| `allInferred`              | No fixes and every criterion `inferred`: surfaced, not held.                                                                                                    |
| `testFileCheck`            | `read`, `unread` or `unlisted`; a record saved before it reads as `unlisted`, not checked.                                                                      |
| `auditMissing`             | `1` when the review returned no audit, else `0`; a record saved before the audit reads `0`.                                                                     |
| `auditUnrecordedCommands`  | Audit commands absent from the review session's command record.                                                                                                 |
| `auditUnchecked`           | Audit commands not cross-checked because the command record was unavailable.                                                                                    |
| `auditEmptyTables`         | An empty `risks` table, and an empty `claims` table over a pull request body with text.                                                                         |
| `auditRefutedClaims`       | Claims the review marked `refuted`.                                                                                                                             |
| `auditUnresolvedDefects`   | Audit defects left `unresolved`.                                                                                                                                |
| `auditCouldNotRun`         | Commands the review could not run (`couldNotRun` rows).                                                                                                         |
| `auditRowsWithoutEvidence` | Claim or risk rows without their evidence or probe, risks naming no `file:line`, risks whose probe is not recorded, and unsettled body lines marked unverified. |
| `auditNoRedEvidence`       | Added test files with neither a `red` row nor a `couldNotRun` row.                                                                                              |
| `repairs`                  | Same-session correction turns the review needed; `null` (unknown, not zero) in a record saved before it was kept.                                               |
| `held`                     | Whether the pull request is held as a draft.                                                                                                                    |

## Hook gate

Policy:

- Implementation commits follow the repository's commit conventions and bypass no hook (no `--no-verify`, no `core.hooksPath` override).
- One verification covers the whole `startingCommit..current head` range (`rangeRejected` in `coordinator/check-correction.ts`, implemented by `checkCommitHooks` in `coordinator/hook-gate.ts`). There is no per-phase gate. `rangeRejected(checks)` returns the correction request the checks and a detected bypass make (`{ findings }`), or null when the range is clean.
- It runs on every head whose checks passed, before the head is pushed, reviewed or handed off. A head already verified clean is not re-run.
- A repository with no executable hooks has nothing to bypass.

Verification:

- It re-runs the repository's `commit-msg` hook against each commit message and `pre-commit` against each commit's diff, in a throwaway detached worktree.
- Hooks come from the starting commit, not from the model's commits.
- `core.hooksPath` resolves explicitly from the repository's config (else git's default hooks directory). The sandbox can write neither.
- When the hooks directory is tracked in the tree (for example `.githooks/`), the scripts are read from a checkout of the starting commit.
- Tracked hook config (`.githooks/`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.*`) is restored to the starting commit's version in each scratch checkout.

Result:

- A rejection means the commit was made with hooks skipped. Nothing is pushed or published; a rejection before the draft push means no branch and no pull request. The run then enters correction.
- The result is recorded as `hookBypass: { detected, evidence, hookChanges }`.
- `hookChanges` lists every model commit that changes hook files or hook config paths (`[{ commit, paths }]`). It is a flag, not a failure, and such an edit never loosens the gate.
- The ended-run report lists a detected bypass and any hook-file changes.

Limits:

- A bypass whose commit the hooks would accept goes undetected (nothing was violated).
- Hooks outside the listed config paths that a repository reads from the tree are not restored.

## Ends and the CLI summary

What each end means (exit code, `reasonKind`, labels, pull request, retry, the report's Your action line) is in [run-ends.md](run-ends.md). The `status` string in the JSON summary is the source of truth.

A `needs-human` end and its state:

- A `blocked` or `question` end always writes run state's `blocker` (`null` when a question gave none), which the report and the CLI summary read. Only a record without the field, saved before this, falls back to `implementationReport.blocker`.
- That state keeps the questions, the blocker and, for uncommitted edits, a diff summary (`implementationReport.diffSummary`). The edits stay in the retained worktree.
- The report always says whether checks were run.

JSON summary, printed by every ended run:

- Contents: the phase (`failedPhase` for failures), error, evidence paths and, for Sandcastle runs, the worktree path and the exact cleanup command.
- The task branch and its worktree live in the run's own repository (`runRepository.repositoryPath` in run state), not in the source checkout. The worktree path is the recorded `taskWorkspace`, or `<run repository>/.sandcastle/worktrees/<branch with / as ->` before one was recorded. A record with no `runRepository` (a legacy run) prints no worktree path, `preserveCommand` or `cleanupCommand`: there is no fallback to the source checkout ([ADR 0006](../adr/0006-independent-run-repository-no-source-fallback.md)).
- A failed run also prints its error on stderr.
- Sandcastle removes a worktree on close unless it has uncommitted changes. The worktree path and its removal step (`git -C <run repository> worktree remove --force <worktree> || true`) print only while the worktree is on disk.
- The cleanup command always ends with `git -C <run repository> worktree prune; git -C <run repository> branch -D <branch> || true`. The steps are independent, so the branch is deleted even when the worktree is already gone, and a second run succeeds.

Preserved model work:

- The ended-run report keeps the model's work whenever the model was invoked and the task branch head moved before the phase failed, whatever the failure (source-git guard, unreadable result, post-model check, a model run that threw).
- Under Summary, the ended-run report shows the implementation summary, review summary and review details in that order when available. It leaves out the review details if the run recorded a posted review comment and has a review summary. Each part is labelled as model-reported and unverified. The review comment shows the review summary followed by the review details when available. On an implement run it opens with the handoff tier on one line: `**Handoff tier: <tier>** for commit <sha>: <reason>; <reason>`. A review that owed screenshots and has none puts the unmet visual evidence note above all of this ([browser-validation.md](browser-validation.md#when-screenshots-are-required)).
- The report shows the commit the model left (for example `Implementation commit` or `Reviewer commit`, marked "(the phase then failed)") and the task branch at that commit.
- That commit exists only on the local task branch, and the cleanup command's `git branch -D` deletes the branch.
- So the summary also carries `preserveCommand`, printed before `cleanupCommand`, whenever a failed phase (or an implementation, correction or review phase that ended `invalid-result`) saved a commit the remote does not hold.
- The saved commit exists only in the run repository, so the command fetches it into the source checkout and saves it there: `git -C <source checkout> fetch <run repository> <saved commit> && git -C <source checkout> branch <task branch>-saved-<sha7> <saved commit>`, where `<sha7>` is the first seven characters of the saved commit. It makes no remote write.
- It fails, and leaves the branch where it was, when a branch of that name already exists, whatever commit it holds. The fetch leaves only unreferenced objects behind in that case.
- The coordinator never runs it; the operator runs it before the cleanup command. Only this operator-run command adds the commit to the source checkout; the run never writes there ([ADR 0006](../adr/0006-independent-run-repository-no-source-fallback.md)).
- `preserveCommand` is not part of the published issue-comment report, except that the invalid-result and unreadable-review sections print the same preserve command with a `push` command, `git -C <source checkout> push origin <saved commit>:refs/heads/<branch>`. The push runs from the source checkout after the preserve command, because the run repository has no remote. A record with no run repository prints neither and says so.

Source-git guard failures:

- The report shows the first 10 changes and a pointer to the full list.
- The full list is run evidence: `source-git-diff-attempt-*.json` under the state directory's `evidence/<task id>/`, also listed in the printed `evidence` paths.
- See [sandbox-boundaries.md](sandbox-boundaries.md#source-git-guard).

## Continuation after a missing result

A model turn that ends without a usable result gets one more turn. Every model phase (implementation, correction, review and exploration) passes its provider the phase's result schema on the first turn and on the resumed one: Claude gets `--json-schema` inline, Codex `--output-schema <file>` with the file in the agent's task-owned `TMPDIR` (the sandbox reads that directory; ADR 0004 is unchanged). Both go through the agents' `extraArgs`, which Sandcastle also appends to a resumed turn's command (no Sandcastle patch; ADR 0002). The schema is generated by `coordinator/result-schema.ts` from the lists `resultShapeError` checks, and `result-schema.test.ts` fails when a schema-valid result does not pass the shape check. Claude validates the result against it and ends the turn in prose when it cannot comply, so that turn is **missing**; Codex constrains its final message, so a wrong `result` value or shape is not produced. Neither provider takes a top-level `oneOf`, so the result is the `report` member of the final JSON object, `{"report": {...}}`, and a field a result may omit is `null` there (the runner drops the nulls before the shape check).

The runner reads each turn's output into exactly one outcome:

- **missing**: the turn has no result: no final object with a `report` member and no `<factory-result>` block.
- **invalid**: a result is present but its `report` is not an object, its content is the wrong shape for the phase, or (a turn without a schema) a block holds invalid JSON or the turn holds several blocks. "Invalid" describes the model's report, not its code.
- **valid**: exactly one result that passes the shape check.

The `<factory-result>` block reader stays for a turn whose output has no schema-enforced object (every fixture and any provider or phase added without a schema), until a soak of real runs shows it unneeded.

Missing and invalid turns are continued; a valid turn is not.

### Shape check

- `coordinator/result-shape.ts` implements it. A valid shape has:
  - a JSON object;
  - a `result` the phase allows;
  - for a `question`, a non-empty array of non-empty strings in `questions`;
  - for a `blocked` result (implementation, correction and review), a non-empty `blocker` and no `questions` (a model that needs a decision asks a question, with the blocker as context);
  - `summary` and `blocker` as strings;
- in review results, optional `details` as a string, including when the reviewer asks a question or is blocked;
  - `choices` as an array when present.
- Implementation results own `prTitle`; reviewed results may update only the body, through `prSummary`, `prEvidence` and `prMergeDanger`.
- The engine's `normalizeResult` applies the same function to what the runner returns. A rejection there is a runner bug and the run ends `failed` without a resume.
- Each turn's phase evidence keeps what was read as `resultRead: { kind, error, blocks }`. `error` is the exact text (the `JSON.parse` message, the validation message, or how many blocks were found); `blocks` is the raw text of every block, or the one final JSON object of a schema-enforced turn.

### Resume mechanism

- The runner calls Sandcastle's `RunResult.resume()` on the first turn's result, exactly once, with the prompt texts in [prompts/README.md](../../coordinator/prompts/README.md) ("Continuation prompts").
- Resume continues the model's own Codex session, so the model keeps its context.
- A second Sandcastle iteration (`maxIterations`) would start a fresh run, so the runner does not use it. Codex cannot fork a session, and the runner does not fork.
- Resume needs the session file on the host. `captureSessions` is `true`, and `sessionStorage` points both ends at `<codex-home>/sessions`, because the agent's `CODEX_HOME` is mounted at the same path in the sandbox.
- `coordinator/continuation-seatbelt.test.mjs` exercises this under real Seatbelt with a stand-in `codex` executable.
- The resumed turn runs inside the same source-git guard and sandbox as the first (so the provisioned git hooks apply), with the same agent options.
- It writes its own log file, `<task>-<phase>-<n>-continuation.log`.
- Commits from either turn count as the phase's commits. The result is read from the resumed turn's output only.
- The idle timeout (`PHASE_TIMEOUT_SECONDS`, 600) applies per turn, so a phase with a resumed turn can take about twice as long.

### The correction turn

The Continuation is not the only in-session turn. After it (or after the first turn, when it was not needed), the runner asks whether the turn just read has a failure the coordinator cannot normalize: pull request text that breaks a rule (`pr-text`, `coordinator/pull-request-text.ts`), or a result that is still **invalid** after the Continuation (`invalid-result`). If so, the same session is resumed once more, with the validation error as the prompt (`coordinator/sandcastle-runner/correction-turn.ts`), before the run ends and before any GitHub write.

- The budgets are separate: a phase may spend the Continuation and then the correction turn, so at most two in-session turns per run, neither counted against the task's 3-run cap.
- When neither of those applies, a phase's caller may claim the same single turn for a usable result through the context's `extraCorrection` hook (`extra`). The hook is asked only when the turn can be resumed, and may answer asynchronously. The runner sends its prompt as opaque text. A reply that cannot be used (no valid result, or a pull request text problem) does not replace the result the hook was asked about: that one stands, and the hook's `onUnusableReply` is called ([#1008](https://github.com/relomy/software_factory/issues/1008)). So does a follow-up turn whose model process exited with a failure: the earlier result stands, the recorded correction has `resumed: false` and a fixed reason with nothing from the raw error. The phase still fails when the turn timed out (its process may still be writing), when the run's signal is aborted (the abort error is rethrown), when the branch head or working tree changed during the failed turn or cannot be read, and for a `pr-text` or `invalid-result` correction ([#1229](https://github.com/relomy/software_factory/issues/1229)).
- A **missing** result is not corrected; it stays a failure as above. The phase evidence (`resultRead`) is kept for each turn.
- The turn is recorded in the history entry as `correctionTurn: { kind, reason, evidence }`, and the report lists it. It writes its own log, `<task>-<phase>-<n>-correction.log`.
- It applies when the run publishes (`requirePullRequestText`). A turn that a model fixes continues to publication; if it is still wrong, an implementation's PR-text failure ends `needs-human` (`invalid-pr-text`), a reviewer's ends `failed` (`invalid-pr-text`), and a still-invalid result takes the `invalid-result` end below, with all three turns in `invalidResult`.
- The engine renders the same text again when it normalizes the result, as a backstop.

### Automatic retry of a transient fault

A model or checks phase that throws a transient fault is run once more inside the same run ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md), #858). The retry is made where the phase is run (`coordinator/phase-execution.ts`), and the fault is matched at its origin by `coordinator/transient-fault.ts`: a Node network error code, or a `TransientFaultError` an origin throws for a cause it classified. A message is never matched.

- It happens at most once per run, not after the run's deadline or an abort, and not when the failed phase left the run repository's task workspace changed. That is read from git, whatever the error carries: a moved task head or a dirty worktree is model work, and a workspace that cannot be read is not known to be clean. A phase writes nothing to GitHub; publication, the review comment and the report are not phases and are never retried.
- It is saved before the second attempt in `automaticRetries` (`phase`, the failed `attempt`, `cause`, `at`). The failed attempt stays in `history` with status `failed`, and the retry is its next attempt. No state is reset and `runNumber` is not changed.
- A second transient fault, and any deterministic fault, end the run `failed` as before. The report and the CLI summary (`automaticRetries`) name the retry.

### Ends after the resume

A result that is still **invalid** after the Continuation and the correction turn makes the runner reject with `InvalidResultError` (`coordinator/invalid-result-error.ts`). The error carries:

- the phase;
- each turn's read (kind, exact error text, raw blocks, evidence path);
- the head (only when it moved) and the phase's commits, both read from git.

Nothing comes from the damaged text.

Implementation and correction:

- The run ends `failed` with reason kind `invalid-result` (exit 1). It is a fault of the factory, not a decision for a human.
- `failedPhase` stays unset. The history entry has status `invalid-result`, with `invalidResult` kept beside the git head as `modelWork` and the commits as `commits`.
- When the head moved, the configured checks run on it once (recorded in `checkAttempts`) with no correction cycle. Nothing is pushed or published.
- With no head move there is nothing to check or preserve.

Review (decided from git alone):

- With a reviewer commit, the commit becomes `currentHead` and `modelWork`. The run ends `failed` (`invalid-result`) with no checks, push or pull request write other than the raw-block comment.
- With no reviewer commit, the run ends `human-review` (exit 0, no reason kind) with `state.unreadableReview` set.
- In that case the pull request stays draft and is never marked ready, so exit 0 does not mean the pull request is ready (see [GLOSSARY.md](../../GLOSSARY.md#end-statuses)).
- The report and the CLI summary's `note` say so, and carry the error, the raw review in a fenced block and the evidence paths.

Ending `failed`:

- A **missing** result after the resume, a resume that throws, and a `normalizeResult` rejection end `failed`.
- A missing result keeps the model's commit (`modelWork`). The message names each turn's raw-output evidence file (`<first> (first turn), <second> (resumed turn)`).
- A turn with no session id to resume (Sandcastle returns no `resume`) is not resumed. An invalid block goes straight to the `invalid-result` end; a missing block fails.
- If `resume()` itself throws (other than an abort), the phase fails with an error that says the resume failed. The error carries the first turn's error as `cause` and names the first turn's raw-output evidence file.

### Unreadable-review comment

Both unreadable-review ends:

- run no final checks and push nothing;
- do not edit the pull request, mark it ready or post the usual review comment;
- take nothing from the raw text as a summary, choice, head or pull request text.

When the run has a pull request, it posts one comment through `postUnparsedReview`:

- The raw text is fenced and labelled unparsed model output, with marker text neutralised.
- Several raw blocks join into that one text, each introduced by a `Block <n> of <total>:` line.
- The run-scoped `software-factory-unparsed-review:<task id>` marker deduplicates it.
- `state.unreadableReview.comment` records the outcome: `posted`, `failed` with the error, or `skipped` with no pull request. A failed write never changes the end.
- With `--no-writers` no comment is posted and the raw blocks stay in the history entry (`invalidResult.blocks`).

### Recording

- Each turn's returned run is its own evidence artifact.
- The history entry gets `continuation: { kind, reason, evidence: [first, resumed] }`. `kind` is `missing` or `invalid`; `reason` is the first turn's error text.
- The entry is written before the resume starts and completed after it, so a resume that throws still shows it was attempted.
- When the phase ends after the resumed turn, that turn's returned run is still retained as evidence (or an `unavailable` marker).
- The CLI summary lists `continuations` (phase, attempt, kind, reason, absolute evidence paths).
- The report adds a line under the phase in "Phases recorded", followed by the error text.
- Report evidence paths are relative to the state directory; CLI summary paths are absolute.

### Session privacy

After every agent phase, the captured sessions tree (`<codex-home>/sessions`, which holds the prompt and the model's output) is made owner-only: directories `0700`, files `0600`.

## Writer identity

Policy lives in [writer-identity.md](writer-identity.md). Mechanics:

- Every factory run (the `factory_ops` receiver or `scripts/factory-as-user.sh`) is unattended and writes with the GitHub App installation token the run minted. The attended writers remain in the CLI for runs outside the factory user: they use the scoped credential in the `FACTORY_WRITER_TOKEN` environment variable when set. It is read once, when the run opens its writer session, and never passed on the command line; the session serves it as `GH_TOKEN` for `gh`, as a git auth header for push and through `secrets()` for redaction and for refusing a setup PAT equal to it.
- Attended without it, those writers fall back to the operator's current `gh` login and ambient git credentials.
- The identity actually used (`github-app`, `explicit-credential` or `gh-fallback`, plus the App's `<slug>[bot]` or the `gh` login when resolvable, never the token) is recorded as `writerIdentity` in the run state, the CLI output and the ended-run report.
- With `--no-writers` the identity is recorded as `{ mode: "none" }` and no GitHub writes are made.
- With `--no-writers` the report is stored in the state (`report.status: "not-published"`, with `report.body`) and printed after the JSON summary.
- The adapters live in `coordinator/gh.ts` and its folder `coordinator/gh/` (the command runner in `command-runner.ts`, the tracker in `tracker.ts`) and take an injected command runner. Tests use a fake `gh` and never touch GitHub.
- A discussion reader gives the reviewer the issue and pull request discussion in addition to `input.comments`. A read failure is recorded as a `discussion-read-failed` event and does not fail the run.
- In the implement flow the review prompt's pull request title and body are rebuilt from the run's `prTitle`, `prBody`, starting commit and published commit. When one of them is missing the prompt shows them empty and the run records a `review-pull-request-text-unavailable` event naming what was missing; it does not fail the run.

## Publication

### Draft pull request

- Publication runs when a `publication` option (git and tracker seams) is supplied.
- The first push after passing checks creates a draft pull request based on `main`.
- Its body carries the factory marker and `Closes #<issue>` so the issue closes on merge.
- Publication finds an existing pull request by marker, creates the draft, dedupes the review comment by marker, and marks the pull request ready.

### Final review and ready transition

Review is the final step.

- The reviewer's resulting commit gets final checks. Failures allow corrections within the shared budget and deadline, then another check run.
- On success the coordinator pushes with `--force-with-lease` against the last published SHA, posts the review comment (`tracker.postReviewComment`) and marks the pull request ready (`tracker.markReady`).
- Just before the verdict comment, `completeReview` posts one inline review (`tracker.postInlineReview`, `POST /pulls/{n}/reviews`, type `COMMENT`, at the reviewed head). It holds one comment (`side: "RIGHT"`) per `unresolved` or `declined` finding whose line is on the right side of a hunk of the diff, read through `tracker.readPullRequestDiffLines` (`GET /pulls/{n}/files`, each file's `patch`; added and context lines count, deleted lines and a file with no `patch` do not). A `fixed` finding, a finding with no line, and one outside the diff are not posted inline and stay in the verdict. With none to post, no review is created. The review's body carries `<!-- software-factory-inline-review:<run id>:<head sha> -->` and the review is skipped when a review by the factory already holds it, so a resumed run posts once while another run, or a new head, posts its own. Every inline comment starts with `<!-- software-factory-inline-finding:<run id> -->`, so the discussion reader drops it. A failed or refused post never changes the run's end: it is recorded in `review.inline` and the verdict gains one line, `Inline comments not posted: <reason>`, with host paths and tokens removed.
- When the review gate holds (an unresolved required finding or an unmet criterion), the pull request is not marked ready and the run ends `needs-human` (`unresolved-findings`). A factory-owned pull request that was already ready is converted back to a draft first (`tracker.markDraft`, `gh pr ready --undo`); one the factory does not own is left as it was, and the comment says so.
- A moved remote head refuses the push; the run fails with the pull request still draft.
- Persistent final-check failure ends `checks-failed` with the pull request still draft. It posts one best-effort pull request comment with fixed text pointing to the run report, deduplicated by a per-run marker.
- A failed write of that comment is recorded as a `final-checks-notice-failed` event and does not change the outcome.
- With no pull request, no writers, or any other end, nothing is posted.
- Merge and deployment stay manual: the coordinator has no merge, deployment or trigger integration.

### Independent runs

- Publication reads the intended remote URL from the source repository's configuration (read only). It refuses a remote that resolves to the source or run repository.
- Nothing is fetched back into or written to the source repository, and the run repository has no remote.
- The host prepares locked private Git inputs using a repository-scoped read grant. Sandcastle runs the recorded `.factory.json` setup commands in order, followed by the configured pre-push hook, in Seatbelt on a clean checkout of the approved commit in a separate validation repository. Prepared inputs are mounted read-only. Both credentials stay on the host.
- Failed preparation, failed or timed-out setup (10 minutes per command), or a failed hook stops publication. In unattended mode a failed hook also stops further GitHub calls through the writer session.
- After validation, the host pushes the approved SHA from the run repository with pre-push dispatch and submodule recursion disabled. An explicit lease uses the destination state observed before validation.
- See [ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md#superseding-decision-2026-11-27-474).

### Release gate

`npm run acceptance` is the release gate. It runs `format:check`, then `npm test`, then `npm run acceptance:independent` (`scripts/independent-acceptance.ts`).

The last step:

- needs a clean, committed checkout after `npm run setup`;
- creates a run repository at the checkout's HEAD, records an approved head on top of it and publishes that head through the real publication path to a disposable bare remote (never the checkout's origin);
- adds a fixture pre-push hook (`acceptance-hooks/pre-push`, which runs `node --test` on `acceptance-fixture/*.test.mjs`) and a passing fixture test to the approved head's tree, and points the run repository's `core.hooksPath` at it, so the gate proves publication honours a target repository's pre-push hook without depending on this repository shipping one ([#437](https://github.com/relomy/software_factory/issues/437));
- runs the repository's setup followed by the hook in the isolated publication validation checkout;
- requires a successful sandbox hook result from the publisher and checks that the remote receives the exact approved SHA. The fixture hook verifies that its checkout matches the proposed update on stdin before running the tests;
- requires the control candidate to fail with the deliberate fixture test error and verifies that its branch is absent on the remote;
- fails when the source repository's refs or configuration changed;
- prints JSON evidence: pinned source and approved SHAs, remote head, hook runs, environment, setup and storage cost.

`coordinator/independent-acceptance.test.ts` covers the gate's own logic. Only a real `npm run acceptance:independent` pass satisfies the gate.

## Reviewing an existing factory pull request

`run --review-pr <number> --repo <checkout> --task <file>` starts a run from the pull request's current head, recorded as the starting commit.

Invocation:

- `cli.ts` requires a `--task` file (hand-build one from the issue's title and body) and rejects `--issue` together with `--review-pr`.
- The other flag restrictions are in the `run` option validation in `cli.ts`.
- The task id must be new for each such run.

Eligibility: the pull request is open and GitHub confirms both its head and base are in the requested repository. Any base and head branch are allowed. If a factory run marker is present, its saved publication must verify the PR repository, number and head branch; an absent, malformed, ambiguous or mismatched record is refused before lease acquisition. An unmarked PR is eligible. Both `review --pr` and `run --review-pr` use these same checks.

Sequence, complete when the pull request is ready or the run has ended:

- The run executes the checks on that head.
- The implement run's review starts with a standards review in a session of its own ([ADR 0020](../adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md)): read-only prose with no result schema, whose leftovers are discarded and recorded, then the review session with its final message as data. A standards session that fails does not fail the run: the review is told that none is available, and the comment says it did not run.
- It then runs the final review sequence: fresh review, re-checks of any reviewer commit, a guarded expected-SHA push to the pull request's branch and one review comment. This review is not the implement run's: it is up to four turns of one session, prose (`prompts/pr-review.md`), a list of findings, a settle of the suspicions, and a fix of the confirmed ones ([ADR 0019](../adr/0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)). The configured checks run on the fix commits while the review phase is still open; a failure they introduced is sent once to the fix turn's own session for one repair and checked again. The fix commits (and the repair commit) are pushed when the checks pass. When the repair does not clear the failure, the coordinator checks the earlier fix commits, newest first and with no model turn, and pushes everything up to the newest one that passes; a finding whose fix was dropped stands unresolved. When none passes, or the failure gets no repair, the fix commits are discarded and every finding stands unresolved. Either way one line in the review comment says what was kept or discarded, and why. A fix commit that changes a file under `.github/workflows/` (which the App cannot push) is discarded before the checks run, and every finding stands unresolved with that reason; a repair commit that does is a repair that cannot be kept. A check that times out discards the fixes and the finished review is still posted. A confirmed required finding left unresolved holds the pull request as a draft. Only verified factory publications receive body updates and automatic readiness; other PRs keep their body byte-for-byte and their draft status.
- The reviewer receives the current PR title and body as the author's claims, with the task and discussion. A wrong claim is an ordinary finding; the review never rewrites the body text, and the coordinator updates only the footer's `Head`.
- A pull request whose diff is empty gets a comment saying there was nothing to review, and verified factory publications still go ready.
- The run reports to the pull request itself and follows the same writer identity rules.

Review diff:

- The reviewer compares against the merge-base of the head and the tip of the pull request's own target branch, so its diff and log are the pull request's changes.
- The target branch is fetched from `origin` once, in the same fetch that supplies `.factory.json`.
- The starting commit and every publication guard stay on the head.
- `pullRequestReview` records the target branch, its tip, the merge-base and the head.

Edits and failures:

- On verified factory publication edits, the coordinator preserves the original run marker, closing directive and starting commit, and updates the footer's `Head`. Other PR descriptions are never edited.
- When a reviewer commit or final-check correction changes the published head, the body is updated even when its model-written text is unchanged.
- A missing update capability is checked before pushing when a verified factory PR needs a metadata edit.
- If GitHub rejects a metadata edit after a successful push, the run fails. It retains the pushed commit in `publication` state and does not mark the pull request ready.

Rescue:

- `--review-pr` runs are not resumable.
- Rescue a failed review with a fresh run, `--review-pr <number> --branch <new name>`, which reviews the pull request from its current head.
- Nothing carries over from the failed run. The failed reviewer's commit joins the new review only if the operator first pushes the saved commit (the `<task branch>-saved-<sha7>` branch from `preserveCommand`) to the pull request's branch, a deliberate step the coordinator never takes.

## Recovery

### Workflow-file publication refusal

An implementation, correction or review commit that adds, changes or deletes a path under `.github/workflows/` cannot be pushed by the unattended App, which has no Workflows permission. After checks pass, publication detects this diff before accessing the remote branch and ends `failed` with category `workflow-files-need-human`. The commit stays at `refs/factory/publication/<commit>` in the run repository. The issue report includes the successful checks, retained SHA and ref, and commands to fetch the ref, push it under an operator identity and open a pull request. This is a failed outcome, not a retryable `needs-human` result; publish the retained commit manually.

### Retry

Reapplying `agent:implement` or manually dispatching `implement` routes the
saved task through the coordinator. A task without a record starts its first
run. A record with `publication-started` uses publication recovery first and
never reaches retry rules. Otherwise, a retry starts a new run of the same task
from the current `main` tip and archives the ended record.

The retryable set is `needs-human` with reason `question`, `blocked` or
`invalid-pr-text` from the implementation; `failed`, including a factory fault
(`invalid-result`) and a run a source-git guard stopped (`sourceGitDiff`); `checks-failed` with reason `pre-existing`,
`correction-budget-spent` or `unknown-failures`; and `checks-failed` with reason
`setup-on-starting-commit`, while the head is still the starting commit and no
implementation completed (retry checks both again). A `checks-failed` record
saved before reason kinds derives its basis from its last check attempt and setup
facts, as before. An abandoned record is judged by its saved outcome: abandoning
a `running` record saves it `failed`, so it retries; one that kept an ended
outcome keeps that outcome's input rule. Unconfirmed cleanup refuses first,
abandoned or not.

These are refused: `correction-exhausted`; `unresolved-findings` (a human acts on the findings); a `failed` end from a review (an
`invalid-result` or a reviewer's `invalid-pr-text`: the run reached review); a `needs-human` or
`checks-failed` record saved before reason kinds with no derivable basis, or with
a kind the code does not know; a status the code does not know; `running`,
`human-review` and `published`; publication intent, a publication, a pull request
review or a `review` history entry (a `failed` end with category
`workflow-files-need-human` has `publication-started`, so it routes to
publication recovery, not retry); unconfirmed cleanup; and every
`unavailable-record` check. A retry starts a new run repository and leaves the
old one untouched, which is why a `sourceGitDiff` alone does not refuse it.

A pull request closed unmerged on the publication branch, whether or not it
carries the run marker (one opened by hand counts), does not block a new
run for the same task. Publication force-pushes the branch, opens a new draft
pull request and lists every closed pull request in its body as
`Refs #<n> (superseded, closed unmerged).`. An open unmarked pull request or a merged one on the branch still
refuses, even when closed ones are also present.

Before the coordinator opens or updates a pull request it checks the assembled body (the model's text and the footer) against the issue-reference rule in `coordinator/issue-references.ts`, the module `scripts/pr-issue-references.ts` also uses, in every served repository whether or not its CI runs that script. It repairs rather than fails or parks the run: a comma list after `Refs` or `Part of` becomes one marker per reference (`Refs #1, #2` becomes `Refs #1. Refs #2.`), a comma list after a closing keyword keeps `Closes` for the first reference and uses `Refs` for the rest (the footer's `Closes` is the only closing reference), and a bare `#N` gets `Refs ` in front. A bare `#N` that is a pull request passes the rule, but the repair cannot tell and prefixes it too. A body that passes is published byte for byte. Each repair is saved as `prBodyRepairs` and listed under `Warnings:` in the run report's Summary section, naming the original and repaired text.

A task has at most three total runs. A retried run that ends `failed` counts
toward the cap and is itself retryable until the cap is reached, at which point
the refusal is `cap-reached`. Recovery for a run is otherwise through the host
CLI (`--resume-checks` where supported) or `abandon`.

A question, blocked, `correction-budget-spent` or `unknown-failures` retry needs
a new issue comment: one that differs from the saved request's comments. A
pre-existing-check retry needs a new comment or a moved `main` tip; a moved
`main` tip alone does not serve the other four. Factory reports do not count as
comments. A setup failure on the starting commit, an implementation's invalid PR
text and a `failed` end (an `invalid-result` included) need no new input. Every retry still
needs the explicit request label or a manual dispatch: no event, schedule or run
state starts one. When the required change is absent, the record is untouched and
the refusal names the escape hatch: post a comment on the issue, then reapply the
label. Refusals preserve the live record and retained runtime data. A routing refusal
also leaves one factory-marked comment on the issue with its code, reason and next
action (`coordinator/request-refusal.ts`, [ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md)),
skipped when the same request already has one. That comment is not new input.

The retry line names the ended run as "Retry of run <id> (ended
<status>/<reason>)". A `checks-failed` or `failed` run names its retry
basis as the reason (`failed/failed`), and the archive's `retryOf.reasonKind`
holds the basis.

### `--resume-checks`

`--resume-checks` is the recovery path after a checks failure or interruption of a task-file run (`run --task`). `--issue` implies `--implement-from-main`, which refuses it; those runs recover by [Retry](#retry) or publication recovery.

Requirements, all matching the saved run: task id, starting commit, task content (title and request), coordinator commit and dirty digest, and execution configuration. A supplied source issue that differs from the saved one is refused first, before anything is reopened; a resume that supplies none inherits the saved one ([issue-activity.md](issue-activity.md#supported-resumes)); the association is not part of the execution configuration.

It accepts:

- a saved `checks-failed` state with a completed failed check attempt, or
- a run left `running` by a crash, or `failed` in a later phase, provided its implementation result is recorded, its initialization completed and no unexpected source-git change ended it (`classifyRecovery` in `engine.ts`).

Sequence, complete when the run reaches an end status:

- The engine checks that the run record is self-consistent (the repository's recorded head equals the run's head).
- It reopens the recorded run repository and its task workspace (never the source repository, never a guessed location) and verifies ownership, independent objects and the exact recorded head.
- Only then does it change the saved state and resume, skipping implementation.
- It uses the saved setup and check commands and handoff tier rules and does not re-read `.factory.json`.
- The runner reopens the preserved task workspace at that head. If that workspace holds uncommitted or untracked work, the open stops with that work untouched.
- A task head ahead of the saved head (a model commit made before the state was saved) is adopted only when it descends from the recorded head, and is recorded as a `head-reconciled` event.
- Publication records a `publication-started` event before the push.
- After successful checks, the ordinary fresh-context review runs against the exact current head.
- Questions still end at `needs-human`.

Budget and records:

- The resumed run may use the remaining portion of the two-cycle correction limit.
- `--intervention <note>` records the operator's reason.
- Human questions and resume actions are recorded in the task event history.
- Check attempts retain their head, outcome, findings and attempt-specific diagnostic filenames.
- When a check times out or is cancelled, a bounded stdout tail and an error JSON record the head, attempt and reason. Stderr is unavailable and truncation is marked.

Refusals leave the state record untouched and name the retained repository. Nothing is deleted, migrated or repaired.

- An interruption before the implementation result was recorded needs the model again; its work is kept.
- A state saved before `.factory.json` support (no `setupCommands`), or one with no saved check commands.
- A missing, unsupported, interrupted-during-initialization or inconsistent repository.
- A `--review-pr` run (not resumable).
- A model-sandbox setup failure (see [target-repos.md](target-repos.md#setup-semantics)).

When a checks-only recovery ends, the coordinator reconciles its ended-run report: it updates the existing task-marked issue comment, or creates one through the normal publication path when none exists. An update failure is recorded in the report state without changing the run outcome or replacing the old comment. With `--no-writers`, no GitHub write is made and the report stays local.

An operator-abandoned run is refused here, before the repository is reopened or the state changes: `resumeOrStartRun` (`coordinator/saved-run-resume.ts`, which `runTask` calls) checks the saved `operator-abandoned` event first, and `classifyRecovery` reports it as not interrupted. This covers independent running or failed recovery and a terminal `checks-failed` record alike; the message in the free-text `error` is never what decides it.

Saved execution configurations with legacy `readinessOnly: false` still support checks resume; the comparison treats that field as absent. Saved `readinessOnly: true` parents cannot resume: start a new run or abandon the saved execution. Other configuration differences still refuse recovery. Existing state is neither migrated nor deleted. A runner setup failure during implementation requires a new run; repository setup failures still end `checks-failed`.

### Saved-run validation

The saved-run file is checked where it is loaded: `resumeOrStartRun` passes the parsed JSON through `parseSavedRun` (`coordinator/saved-run-validation.ts`), and `SavedRun` is the type that parser returns. A record that lacks or mistypes a field the engine reads (`taskId`, `status`, `currentHead`, `startingCommit`, `correctionCycles`, `history`, `checkAttempts`, `events`, `reviewedHeads`, and the `publication` and `runRepository` records when present) is refused with a message that names the task and the field, and the file is left untouched. A new run's record and the run repository metadata recorded during a run go through the same parsers. The checks keep every other field as the record has it, so the format on disk is unchanged and no migration runs; a record written before the check loads if it has those fields.

### Operator abandonment

Inspect and stop the coordinator, its descendants and sandbox work, then copy the command suggested by `status`, replace its reason placeholder and run it. An evidence reference is optional.

`coordinator/abandon.ts` (`abandon` command; how-to in [coordinator/README.md](../../coordinator/README.md#abandoning-a-stranded-execution)) lets an operator who has inspected and stopped a stranded run retire it locally. It acquires the same directory lease as `runTask`, so any existing lease (held, stale or malformed) refuses it without waiting, reloads the selected record, and verifies its content digest and recorded run identity (`--expected-run-id` is required whenever the record carries a run identity, and `status` shows it). It does not call `finish` (`coordinator/run-outcome.ts`), so no reporter, label or other remote effect runs.

- A `running` record becomes `failed`: `currentPhase` is `finished`, `finishedAt` is the operator's decision time, the prior phase moves to `failedPhase`, and `error` names the operator abandonment. History, including unfinished `started` entries, is untouched and no model result is invented.
- Records already at an end status keep status, error, finish time, findings and report.
- One appended `operator-abandoned` event holds the reason, time, execution identity, prior outcome, phase and error, the operator's stopped-work attestation, and any supplied evidence reference. It is saved with the end facts in one atomic write; if that write fails the record is unchanged.
- The decision time does not say when descendants actually stopped, and no cleanup success is claimed.

### Lease

- The lease serializes all tasks sharing one state directory.
- A crash leaves `active-task.lock` in place deliberately, so another process cannot silently duplicate work.
- Clearing a stale lease: [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).
- The lease is held through runner close and the final activity-label synchronization, and released in a `finally`. A managed run is refused while the canonical directory holds unresolved records: [issue-activity.md](issue-activity.md#admission-and-unresolved-work). A stale label is removed by hand after the execution ends: [issue-activity.md](issue-activity.md#manual-label-repair).
