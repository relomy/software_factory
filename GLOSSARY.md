# Software Factory

Coordinates implementation and review work against software repositories and their issue trackers.

## Language

### Host and people

**Operator**:
The person who owns the factory and its host. They act through their own macOS account, never as the factory user.
_Avoid_: user, admin

**Factory user**:
The dedicated macOS account that every factory run executes as. It holds the factory's credentials and none of the operator's.
_Avoid_: account, factory account, operator account

**Runner**:
Three things here, so say which. The **phase runner** executes a phase (Sandcastle, or the fixture runner). The **CI runner** runs a pull request's checks: GitHub-hosted in this repository, while some private repositories use a self-hosted one under the credential-free `cirunner` account ([ADR 0018](docs/adr/0018-a-repository-variable-chooses-the-forwarders-runner.md)). The **product runner** is a self-hosted Actions runner that runs factory requests as the **Factory user**. The `software-factory` design skill's "runner" is only the machine a run executes on.

### Repositories and work

**Source repository**:
The repository from which a factory run takes its starting point (the local checkout named by `--repo`). The checkout belongs to the factory user, not the operator. It remains distinct from the run repository.
_Avoid_: target repository, source checkout

**Served repository**:
A source repository the factory accepts GitHub requests from: the factory's GitHub App is installed on it and its default branch holds a valid `.factory.json`. Every served repository may request every operation; a repository opts out by having no `.factory.json`.
_Avoid_: forwarded repo, registered repo, target repo

**Run repository**:
A repository owned by one factory run, independent of the source repository and other runs. It holds the run's work and history through execution and recovery. It is pinned to the run's starting commit and never falls back to the source repository, even when its own storage is unusable; a run that cannot reopen it is reported and its storage is retained.

**Legacy run**:
A run saved before run repositories existed (no `runRepository` in its state). Its task workspace is rooted in the source repository, and it keeps that behavior for recovery.

**Task workspace**:
The working files used by a factory task's model and checks. It belongs to the run repository.
_Avoid_: task worktree

**Starting commit**:
The commit a run is pinned to and measures against (`startingCommit` in run state; `baseCommit` in code and prompt arguments). For `run --issue` it is the `main` tip at run start, for a task file its `input.head`, and for `--review-pr` the pull request's current head. Setup and check commands, the baseline and the hook gate all use it. It is also the run's **diff base**, except on `--review-pr` runs, where the two differ.
_Avoid_: base commit, base head (`baseCommit` is the code and prompt identifier only)

**Diff base**:
The commit a run's change is measured from. For an implementation run it is the starting commit. For a `--review-pr` run it is the merge-base of the pull request head and its target branch tip, so commits the target branch gained after the pull request branched are not counted as the pull request's own. For an `update-branch` run it is the base tip that was merged in, which is that merge-base once the merge is done. It is one commit for the whole run, and a run may have none.
_Avoid_: base commit (the starting commit's code identifier), target tip

**Task branch**:
The branch the run commits its work on. Implementation runs derive it from the task ID as `factory/<task id>`; other runs take it from `--branch`.

**Task**:
One logical unit of coordinator work and its saved state, identified by its **Task ID**. It can have several runs. The `software-factory` design skill's "task" is a kind of work, which here is an **Operation**; its "run" matches a run here.

**Task ID**:
The identifier of a **Task**.

**Operation**:
A kind of work the factory performs on request: Implement, Explore, Review or Update branch. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md).
_Avoid_: task (a **Task** is one unit of work)

**Retry**:
A new run of the same task, started by reapplying `agent:implement` (or a manual dispatch of `implement`) after a run that ended before publication with a retryable status: `needs-human` (`question`, `blocked` or `invalid-pr-text` from the implementation), `failed` (a fault of the factory included), or `checks-failed` (`pre-existing`, `setup-on-starting-commit`, `correction-budget-spent` or `unknown-failures`), including an abandoned record judged by its saved outcome. A question, blocked, `correction-budget-spent` or `unknown-failures` end needs a new issue comment first (`pre-existing` needs a comment or a moved `main` tip); the others need no new input. It starts from the current `main` tip, archives the ended record and never reopens the ended run; reopening is recovery. It may later be seeded from the archived run's commits. A task has at most 3 runs, and a retried run that ends `failed` is itself retryable below that cap. An **Automatic retry** inside a run is not a Retry: it starts no new run and does not count against the cap.
_Avoid_: re-run, new attempt

**Run ID**:
Identifies one execution and correlates its diagnostics. A task ID identifies the work; a run ID identifies an execution of that work.

**Archived run**:
The saved record of a run that a retry superseded, kept unedited under `archive/<task id>/` in the state directory, with its run repository and evidence left where they were. It is evidence, never an unresolved record, and is not scanned by admission.

**State directory**:
The local directory holding saved run state, evidence and the lease (default `~/.local/share/software-factory/coordinator/`). Runs for one repository in a state directory share one lease; runs for different repositories do not.

**Lease**:
The lock file in the state directory that lets one run at a time hold a repository. A run for `owner/name` takes `repo-lease.<owner>+<name>.lock` (lower case), so two runs for one repository never overlap, and runs for different repositories can overlap, because admission refuses a run only for an unresolved record of its own repository, or one whose repository cannot be read. A run with no repository, `prune` and `abandon` take `active-task.lock`, the whole-directory lease, which excludes every other lease and is excluded by every one; a run that finds `prune` holding it waits up to 10 minutes for it, and one held by any other task refuses at once. A crash leaves it in place on purpose; an operator clears a stale one.

**Activity label**:
The coordinator-owned `agent:in-progress` label on a run's **Activity target**, with `agent:needs-attention` meaning a factory run on that item needs you. It reports managed executions (those in the canonical state directory) only; presence may be stale and absence proves nothing about other runs. See [docs/coordinator/issue-activity.md](docs/coordinator/issue-activity.md).

**Activity target**:
The item a run's activity labels are written to (`activityTarget` in run state: repository, number, issue or pull request). Implement, a manual task and Explore target their source issue (an Implement run also labels the pull request it published, though its `activityTarget` stays the issue); a Review targets the pull request it reviews. Distinct from the **Source association**. See [docs/coordinator/issue-activity.md](docs/coordinator/issue-activity.md).

**Request label**:
An operator-applied label asking the factory to perform one operation: `agent:implement` or `agent:explore` on an issue, `agent:review` or `agent:update-branch` on any open same-repository pull request. The factory consumes the request when it starts handling it, and saved run state determines eligibility. Reapplying `agent:implement` is routed by saved state to a first run, publication recovery, retry or refusal. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md).
_Avoid_: trigger label, queue label

**Model selection**:
The provider and model a run requests, saved as `executionConfig.modelSelection` before model work. An Implement or Explore request may choose it with a `Model:` entry in its **Provenance footer**, and only a value on the coordinator's allowlist is accepted; with no entry the operation's default applies. The allowlist and the defaults live in one coordinator file that changes by reviewed commit, and explicit command-line flags override both. See [ADR 0017](docs/adr/0017-a-request-chooses-its-model-from-a-reviewed-allowlist.md).
_Avoid_: model choice, agent, model alias

**Provenance footer**:
The last non-blank line of a request issue's body: visible entries separated by a middle dot with a space on each side (for example ``Model: `codex/gpt-6.1-terra` ``) that say where the request came from and how to run it. The coordinator reads it only after the trusted-author check, and acts only on `Model:` (**Model selection**) and `Explore prompt:` (**Review issue**).
_Avoid_: signature, metadata block, hidden marker

**Review issue**:
An `agent:explore` request issue whose **Provenance footer** carries both ``Filed by factory_ops job `<name>` `` and ``Explore prompt: `architecture-review` ``, asking for an architecture review of the repository. Its body may list earlier proposals and recently examined areas, which the agent reads as untrusted data. The host closes it after a successful review, so an open one is still running or stuck ([explore.md](docs/coordinator/explore.md#closing-the-review-issue)). Any other `Explore prompt:` entry, or that entry without the `Filed by` entry, runs an ordinary **Explore** whose report says so.
_Avoid_: review request (`agent:review` is a pull request review)

**Architecture candidate**:
One strong deepening opportunity an architecture review proposes: a title, the problem and its evidence, two or three options with trade-offs, and open questions, with no verdict. A report holds at most two, in their own section. After the report is published the host files each as its own `needs-triage` issue, ending with a host-built footer ([explore.md](docs/coordinator/explore.md#candidate-issues)).
_Avoid_: finding (any observation in an **Explore** report), recommendation

**Worth exploring**:
The middle tier of an architecture review's ranking: an idea that misses the strong bar but is worth a look. The report ranks it under that tier and the host never files it.
_Avoid_: weak candidate, minor finding

**Speculative**:
The lowest tier of an architecture review's ranking: a hunch with little evidence yet. The report ranks it and says what evidence would promote it; the host never files it.
_Avoid_: hypothesis, low priority

**Areas examined**:
The section of an architecture review's report that lists the areas the agent says it read, so a later review can look elsewhere. An **area** is a module- or directory-sized part of the repository whose main files were read closely enough to judge its interface, its callers and its tests; listing a file or seeing it in `git log` does not count. A review that finds no candidate and examined fewer than five areas (all of them, if the repository has fewer) ends `inconclusive`. The list is self-reported and the coordinator does not verify it.
_Avoid_: coverage, audit trail

**Receiver**:
The factory workflow that takes forwarded requests and has the coordinator run them on the product runner. The repository that holds it need not be the one a request is about.
_Avoid_: Factory dispatch (a workflow name the forwarder shares), central workflow

**Forwarder**:
A served repository's workflow that turns the operator's request label into a forwarded request to the receiver. It runs no factory code and checks out nothing.
_Avoid_: sender, relay

**Forwarded request**:
A request for one operation that reaches the receiver naming the served repository it is for, sent by that repository's forwarder or dispatched by the operator by hand. It stands for a request label there, which the receiver confirms the operator applied before consuming it.
_Avoid_: dispatch (unqualified), remote request

**Source association**:
The normalized source repository and issue a run is explicitly tied to (`sourceAssociation` in run state). Only explicit input supplies it (direct `--issue`, a manual task's `input.sourceIssue`, `--source-issue`, or a saved association for resumes); a task name, text, PR number or report destination never does. It is not the label target of a Review: that is its **Activity target**.

**Operator abandonment**:
An operator's local, audited decision that a stranded execution is retired (`abandon`, saved as an `operator-abandoned` event). It keeps the existing outcome, makes a running engine record `failed` and a null Explore termination `interrupted`, and blocks execution recovery of that attempt. Managed admission treats a record with trustworthy abandonment evidence as resolved, while other unresolved records of the same repository keep blocking. It is not proof that processes or cleanup stopped, and it touches no label or report: the operator removes a stale activity label in GitHub.

**Writer identity**:
The GitHub identity a run writes with: `github-app` (an installation token the run minted for the GitHub App, login `<slug>[bot]`; the writer of every factory run and the only unattended writer), `explicit-credential` (an attended run's `FACTORY_WRITER_TOKEN`) and `gh-fallback` (an attended run's current `gh` login), both only for runs outside the factory user, or `none` (`--no-writers`). It is recorded in run state, the CLI output and the ended-run report, never with the token; see the canonical [writer identity rule](docs/coordinator/writer-identity.md).

**Writer session**:
The GitHub write access a run holds while it runs: its writer identity plus the means to act as it. It lasts only for the run and is never recorded; a resumed run opens a new one.
_Avoid_: writer access, writer credential (for the whole capability)

**Trusted author**:
The author of text a model may read: a GitHub `author_association` of OWNER or COLLABORATOR, or the factory's own App (its `<slug>[bot]` login on a Bot account, the run's `github-app` writer identity). Only trusted authors' text reaches a model: comments by anyone else are dropped and reported by author, and a request (an issue or pull request, or the source issue of a review) written by anyone else is refused. Once those author checks have passed, an issue run's GitHub conversation is locked (a review does not lock its pull request, since GitHub refuses the App's comment on a locked one), before managed admission, which may still refuse the owner's own request. A `--no-writers` run has no writer and does not lock; an attended run with a non-App writer locks with its own identity; an App run locks with the App. See [`coordinator/trusted-text.ts`](coordinator/trusted-text.ts).
_Avoid_: allowed user, collaborator (for the whole set)

### Phases and checks

**Setup input**:
A resource a target repository needs to run setup, such as a private Git dependency. The repository selects the resource and the operator grants the factory access to prepare it for setup in sandboxes and during publication.

**Configured checks**:
All the commands in the target repository's `.factory.json` `checks` list. The coordinator runs them as the checks phase; a model phase is told to run them too.

**Phase**:
One stage of a run, executed through the phase runner: implementation, checks, review or correction. Checks are deterministic commands from `.factory.json`; the other phases are model calls.

**Phase attempt**:
One recorded execution of a phase within a run. A continuation to repair its result remains part of that attempt; recovery is a distinct invocation of the same run.

**Phase result**:
The normalized result of one phase attempt: a closed kind per phase family (change, review, checks), distinct from the result block the model writes. The engine normalizes what the runner returned into it. The baseline is not a phase result.

**Browser validation**:
Reviewer-directed interaction with a running application in a browser to assess user-facing behavior and gather evidence for the review.

**Observer**:
An optional, best-effort recipient of a run's lifecycle facts, independent of its execution outcome.

**Observation**:
A partial diagnostic view of a run or phase attempt. It is never authoritative run evidence.

**Explore**:
The `explore` command: an investigation of an existing issue that posts an evidence-backed report as an issue comment. Its experimental edits are disposable; it delivers no commits or pull requests. Its only label effect is the coordinator-owned activity label on its source issue, ended from the saved `finalEndedAt` end fact (saved after cleanup and head capture; not proof the processes stopped). A **Review issue** runs it with the architecture-review prompt and gets the same kind of report; the host then files its **Architecture candidates** as issues.

**Explore verdict**:
The advisory judgement an ordinary Explore gives about its issue, one of six values, `easy-call` (the right change is clear, nobody would reasonably disagree with any decision in it, it is a two-way door, and its pull request needs only a glance; a one-way door is never `easy-call`), `needs-decision` (the owner must decide something: scope, a name, a policy, a trade-off, or whether the work is still wanted), `needs-info` (facts only the reporter has), `blocked` (it waits on something outside this repository), `resolved` (everything the issue asks for is already in the code, each requirement cited with its file and line; anything remaining rules it out) or `stale` (the premise no longer holds, or only part of it does; the claim that failed and what remains are named). Each names one next action: review the pull request, decide, ask the reporter, wait, close as completed, or rewrite or close. Saved results carrying the retired `needs-a-human` still render as written. It is distinct from the `needs-human` run status, which says how a run ended, not what the issue needs. The comment leads with the verdict, a one-line reason and at most 5 key points, and holds the full write-up in a collapsed `<details>` block. A normal end also writes a `software-factory-explore-verdict` marker; a deadline-terminated report shows `Verdict: none (partial)` and no marker. An architecture review gives none. The verdict applies no label.

**Out-of-scope reference**:
A linked reference in an Explore discussion whose repository differs from the run's own (compared case-insensitively). It is never fetched, because the writer credential is scoped to the run's own repository and an unattended read failure stops all GitHub access. It is recorded with status `out-of-scope`, distinct from `read` (the complete reference loaded, a linked issue reduced to its useful fields) and `inaccessible` (a fetch failed), and appears in the report's limitations.

**Baseline**:
The checks re-run on the starting commit, in a throwaway worktree, when a check fails. Its results label each failure.

**Attribution**:
The label a failed check gets from comparing head to the baseline, by check name. Only these values exist: `introduced` (fails at head, not at the baseline), `pre-existing` (fails at both), `unknown` (no baseline result can vouch for it; carries a reason). A pull request review's fix commits get no baseline run: the saved passing check at the starting commit is the baseline, so a failure on them is `introduced`, or `unknown` when none is saved.

**Hook gate**:
The host-side verification that re-runs the repository's `commit-msg` and `pre-commit` hooks, taken from the starting commit, over every commit the model made. A rejection means a hook was bypassed.

**Correction**:
The phase in which the model fixes `introduced` and `unknown` check failures, hook-gate rejections and blocking review findings. All correction sites in a run share one budget.

**Repair turn**:
The one model turn that resumes a pull request review's fix turn's own session, with the output of the configured checks that failed on the fix commits, when every failing check is attributed `introduced` and at least 5 minutes of the run remain. Its reply is not read; the checks run again on its commit. Not a **Correction** (no shared budget) and not a **Correction turn**.

**Source-git guard**:
The control that keeps model phases from changing the run repository's git data other than the task branch: read-only mounts prevent, ref snapshots detect. A detected change ends the run `failed`.

**Continuation**:
The one extra model turn, resumed in the same session, that a phase gets when its result was missing or invalid. Every model phase except a review (implementation, correction, exploration and `update-branch`'s conflict phase) on both providers (Claude and Codex) hands the provider the phase's result schema, on the first turn and the resumed one, so the provider itself refuses a result of the wrong shape and the Continuation is for a result that never came: a turn that ended in prose, or without finishing. A `<factory-result>` block in the output is still read when the turn has no schema-enforced result.

**Correction turn**:
The one further model turn, resumed in the same session after the Continuation (a separate budget), that a phase gets when the pull request text breaks a rule the coordinator cannot normalize, its result is still invalid after the Continuation, or an implementation or correction that would complete left the worktree dirty; when none applies, a `reviewed` result that owes screenshots and has none takes it. The prompt is the validation error, the uncommitted paths, or the request for the screenshots. It runs before any GitHub write, is recorded in the run state and does not count against the task's runs. Distinct from the **Correction** phase, which fixes check failures.

**Rendered pull request body**:
The pull request body the coordinator writes from the model's `prSummary`, `prEvidence` and `prMergeDanger` strings: it supplies the three template headings, in order, and normalizes a leftover closing directive, so the model cannot supply, omit or reorder a heading.

**Review screenshots block**:
The coordinator-owned part of a pull request body that shows the latest review's screenshots, with the commit they were taken at. The coordinator rewrites it after each review that publishes screenshots. The model writes the rest of the body; the coordinator writes only the footer and this block.

**Standards review**:
The review stage that checks a change against the repository's documented rules and a baseline of code smells. It is distinct from correctness (does the code work and is it safe) and spec (does it do what was asked).

**Publication**:
Pushing an approved head to its remote and creating, updating and readying the draft pull request for it, through the writer identity.

**Factory marker**:
The coordinator-owned text in a pull request body or comment that ties it to one run, so retries find and reuse it instead of duplicating it.

**Review replay**:
A review run (`review --replay`) that re-runs the whole review on a pull request's head, open, closed or merged, and writes nothing to GitHub. It keeps its record, summary, lease and any reviewer fix in a throwaway state directory, and is marked `replay: true` in its **Run record**. It exists to measure a change to the review against fixed pull requests. It is not an `explore publish` replay, which publishes a retained Explore report to GitHub.
_Avoid_: dry run, replay (unqualified).

**Run evidence**:
The files saved under the state directory that back a run's claims (raw model output, diagnostics, source-git diffs). Reports and the CLI summary point to them.

**Ended-run report**:
The report written when a run ends. It includes the models' summaries, review details when needed, the verified facts (checks, attribution, hooks, identity) and the phases recorded. With writers on, it is posted to the run's issue or to the pull request for a review run. With `--no-writers`, it is kept in run state and printed.
_Avoid_: run report.

**Implementation summary**:
The implementer's own unverified account of what it did. The coordinator never writes it.
_Avoid_: summary (unqualified), implementer summary.

**Review summary**:
The reviewer's own short, unverified account of a review's outcome in any kind of run, covering what it changed and what a human should check. The coordinator never writes it.
_Avoid_: summary (unqualified).

**Unmet visual evidence note**:
The coordinator-written line at the top of the review comment, above the **Review summary**, naming the matched paths when a required screenshot set is still empty after the **Correction turn**. Only a `reviewed` result gets it. It is written too when that turn went to another problem, its reply was unusable or the browser could not start, and says which. The **Review summary** stays the reviewer's own text.

**Review details**:
The reviewer's full unverified account behind the review summary, covering its findings, their evidence and what was checked.

**Review finding**:
One structured problem a reviewer returns in its `reviewed` result: its axis (`standards` or `spec`), title, path, line (null when not tied to a line), body, **Required finding** or **Optional finding** severity, a **Mistake type** and **Disposition**. The coordinator validates it and decides the gate from it. "Finding" stays off **Architecture candidate**.

**Suspicion**:
A **Review finding** of a pull request review that the reviewer neither reproduced nor fully traced (not `confirmed`). It is never fixed unless the **Settle turn** confirms it, and it never holds the pull request.

**Implement review**:
The review that ends an implement run ([ADR 0021](docs/adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)). It asks whether everything the issue asked for is there, in short turns of one session: list every point of the issue, check the change against the list, findings, fix. It has no settle turn. A pull request review asks how the change could break.

**Settle turn**:
The turn of a pull request review, between the list and the fix, that resumes the review's session with the numbered **Suspicion**s and gives each one answer: `confirmed` (with a severity), `ruled-out` or `blocked`, each with a reason. A confirmed one is fixed like any confirmed finding; a ruled-out one is kept in the comment's folded details; a blocked or unanswered one stays under "Check before merging". It is skipped when there is no suspicion or less than 10 minutes remain, and a failed one leaves the suspicions as they were.

**Required finding** / **Optional finding**:
The severity of a **Review finding**. Required: a correctness bug, a deviation from the spec or an acceptance criterion, or a break of a written rule in the repository's coding standards. Optional: anything else, such as a simplification. A required finding is never declined; an optional one never holds the pull request.

**Mistake type**:
The kind of mistake a **Review finding** is, from a closed list of ten (`MISTAKE_TYPES`, `coordinator/review-findings.ts`): duplication and readability, missing or vacuous test, docs, comments or pull request text out of step, wrong logic or performance, request point not met, unhandled input, missing interaction or visual state, rule or scope not followed, format or lint, and `other`. The run record keeps each fixed finding's mistake type beside its severity; the severity is what the reviewer said, never a must-fix rating, and a finding saved without a type reads as not recorded, not as `other`.

**Disposition**:
What the reviewer did about a **Review finding**: `fixed`, `declined` (with a reason; optional findings only) or `unresolved` (with a reason). A confirmed required finding left unresolved keeps the pull request a draft and ends the run `needs-human` (`unresolved-findings`).

### Ratchets

**Ratchet**:
A rule enforced so that its violations may never increase: new violations fail, existing ones are tolerated up to their allowance, and fixed ones may not return.
_Avoid_: baseline (that term means the checks re-run on the starting commit)

**Allowance**:
The checked-in count of violations a ratchet tolerates, per file and rule. It only ever shrinks: fixing violations never requires editing it, and it is tightened separately after the fix reaches the default branch.
A count-valued rule (one whose violation carries a per-file count, such as `test/count`) lists its exempt files with the entry `1`: the entry is an exemption, compared against the same file at the merge-base, and the file fails when its count grew.
_Avoid_: baseline, grandfather list

**Rollout**:
The planned work that drives a ratchet's allowance to zero through tickets made for that purpose, so nobody is handed a fix merely for touching a file. See [docs/ratchet-rollout.md](docs/ratchet-rollout.md).

**Graduation**:
The point at which a ratchet's allowance reaches zero: its rule becomes an ordinary lint error and its allowance entry is removed.

### End statuses

Every ended run has one status. What each end means (exit code, labels, pull request, retry, next action) is in the table in [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**End status**:
The status an ended run saves in its record's `status` field: `human-review`, `needs-human`, `checks-failed`, `failed`, or a legacy `triage` or `readiness-complete`. A record that has not ended holds `running`, and an older record can hold `published`; neither is an End status. The code names it `EndStatus`; the saved field stays `status`. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Run outcome**:
What a saved record's end means, read once from its status, its reason kind and whether its review result was unreadable (`coordinator/run-outcome-read.ts`). It answers the exit code, three facts (`failed`, `needsOperatorAction`, `awaitsHuman`) and retry eligibility, and holds no wording. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Run record**:
What an ended Implement, Review or Explore run did, as closed, versioned facts composed from the saved record only (`coordinator/run-record.ts`, `schema` 2). It is a fenced JSON block, under the marker `software-factory-run-record:<run id>`, that closes the ended-run report (the Explore report comment for Explore), and the `runRecord` of the CLI summary (the factory_ops receiver exposes it as a job output, relomy/factory_ops#148), so the operator and the weekly analyst can read what a run did without Actions logs. Fields: `schema`, `operation`, `target` (repository and number), `runId`, `taskId`, `runNumber`, `status` (and for Explore the outcome and termination reason), `stopCategory`, `review` (the review gate's saved counts: required findings unresolved, optional findings declined, `inferred` criteria deferred, `tested` criteria downgraded, `inferred` criteria without a named barrier, whether every criterion is `inferred` with no fix, whether the review read no test files over a diff that has some, and whether the gate held the pull request, and each fixed finding's severity and **Mistake type**, each `null` when not recorded and the whole list `null` in a record saved before it was kept; `unknown` for an unreadable review), `pullRequest`, `queuedSeconds` (from the request label being added, read from the event the forwarder named, to the coordinator starting the run; null when no label event applies, as in the automatic Review after an Implement run, or it could not be read), `runSeconds` (from that same start to the run's recorded end, before its report is posted and its workspace cleaned up), both whole seconds and null for `update-branch`, per-phase name, attempt, seconds and, for a phase resumed for one, `correctionTurn` (its cause), `startingRevision`, `modelRequested`, `modelResolved`, `cost` (input, output, cache-read and cache-write tokens and peak context, the largest single-turn prompt, for each phase and summed for the run, read from the native session files with the model-commands reader, subagent transcripts included and each message counted once; a phase whose session could not be read or gave no usage, or which had a later turn that ended without returning, is `not-reported`, never 0 or a partial total; there is no dollar figure), `automaticRetries` and `workspace` (`fresh` when the run created its task worktree, `reused` when it opened one an earlier attempt left, null when unrecorded). Every value is a number, a boolean or a string that matched a closed pattern: no model text, error string, path or check output. A retry's report carries its own record and earlier ones stay unchanged. A run that ended before the engine saved anything (a refusal, a 403, a crash) still writes a record, with a stop category from the thrown error's closed stop code or the exit code. Failing to write a record never changes the run's outcome or exit code.

**Stop category**:
Why a run stopped, one per record: `completed`, `human-question`, `factory-fault`, `check-failure`, `infra-auth`, `timeout` or `refusal`. A thrown error maps to its category through a closed stop code assigned where it is thrown (`coordinator/stop-code.ts`), never by its message. Each end's category is in [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**human-review**:
The success handoff: the factory finished its own steps and a human takes it from here. It is distinct from `needs-human` (the factory stopped before finishing), and exit 0 does not always mean a ready pull request. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Handoff tier**:
An advisory label on an implement run's `human-review` end, `fast-lane` or `full-review`, saying how closely the operator needs to read its pull request, with the facts that decided it. A fact that cannot be known makes it `full-review`. Review-only runs carry none. It merges nothing: the operator still merges every pull request.
_Avoid_: risk tier, review tier

**fast-lane**:
The handoff tier for a pull request that needs only a glance. The review verdict was readable, the reviewer committed nothing, no changed path is sensitive, and the change is under the repository's line limit or touches only its configured lint/config paths.
_Avoid_: low-risk, safe

**full-review**:
The handoff tier for every other implement run's `human-review` end, including any whose deciding facts cannot be known.

**Sensitive path**:
A path whose change always makes the handoff tier `full-review`, whatever the change's size: the factory's built-in list (workflows, prompts, ADRs, the glossary, agent instructions, `.factory.json`) plus any a repository adds. A repository cannot remove one.

**Reason kind**:
Why a `needs-human` or `checks-failed` run ended, saved once in the record's `reasonKind` field when the run ends. Every `needs-human` or `checks-failed` end carries exactly one reason kind. A `failed` end carries one only when it is a fault of the factory (a fault kind). The kinds of each status are in [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**needs-human**:
The run stopped before the factory finished its own steps, at a point where only a human can decide how to continue, and nothing it produced is lost. It is distinct from `failed` (the factory broke or the work did not happen) and from `human-review` (the success handoff). Every `needs-human` end carries a reason kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**checks-failed**:
The deterministic checks fail in a way correction cannot or may not fix. Nothing is published for it unless a draft pull request already exists. Every `checks-failed` end carries one reason kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**failed**:
The factory broke or the work did not happen: a thrown error, a phase that failed, a guard that tripped, or a missing result after the resume. One that is a fault of the factory (the model returned something the factory could not use) names a fault kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Automatic retry**:
One repeat, inside the same run, of a phase that stopped on a transient fault. A transient fault is a cause from a closed list (`provider-rate-limit`, `provider-outage`, `network`, `runner`), matched by a code at its origin (`coordinator/transient-fault.ts`); everything else is deterministic and ends the run as it did before. It happens at most once per run, only for a phase that left nothing in the run repository's task workspace (its head unmoved and its worktree clean, read from git; a phase writes nothing to GitHub), and not after the run's deadline or an abort. It starts no new run, so it is not a **Retry** and does not count against the cap of 3 runs. Every one is saved in the record's `automaticRetries` (phase, failed attempt, cause, time), the run report names it, and the CLI summary lists it. A second transient fault ends the run `failed` with its error, like any other thrown error. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md). The writer session's repeat of one idempotent `gh` call that GitHub failed with a 5xx is not an Automatic retry: it stays inside the call and is not saved ([ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md#amendment-a-github-5xx-on-an-idempotent-call-is-retried-inside-the-call)).

**readiness-complete** and **triage**:
Legacy terminal statuses carried only by old readiness records. No new run produces them; both remain readable and exit 0.
