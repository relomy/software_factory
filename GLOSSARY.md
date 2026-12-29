# Software Factory

Coordinates implementation and review work against software repositories and their issue trackers.

## Language

An entry says what a term means and how it differs from its neighbours, including the values and rules that make up that meaning. Paths, filenames, field and flag names, trigger conditions, limits and call order belong in the reference doc that owns them; link it.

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
The repository from which a factory run takes its starting point. The checkout belongs to the factory user, not the operator. It remains distinct from the run repository.
_Avoid_: target repository, source checkout

**Served repository**:
A source repository the factory accepts GitHub requests from: the factory's GitHub App is installed on it and its default branch holds a valid `.factory.json`. Every served repository may request every operation; a repository opts out by having no `.factory.json`.
_Avoid_: forwarded repo, registered repo, target repo

**Run repository**:
A repository owned by one factory run, independent of the source repository and other runs. It holds the run's work and history through execution and recovery. It is pinned to the run's starting commit and never falls back to the source repository.

**Legacy run**:
A run saved before run repositories existed. Its task workspace is rooted in the source repository, and it keeps that behavior for recovery.

**Task workspace**:
The working files used by a factory task's model and checks. It belongs to the run repository.
_Avoid_: task worktree

**Starting commit**:
The commit a run is pinned to and measures against. It is also the run's **diff base**, except on a pull request review or an `update-branch` run, where the two differ.
_Avoid_: base commit, base head (`baseCommit` is the code and prompt identifier only)

**Diff base**:
The commit a run's change is measured from. On a pull request review it is the merge-base of the pull request head and its target branch tip, so commits the target branch gained after the pull request branched are not counted as the pull request's own. It is one commit for the whole run, and a run may have none.
_Avoid_: base commit (the starting commit's code identifier), target tip

**Task branch**:
The branch the run commits its work on.

**Task**:
One logical unit of coordinator work and its saved state, identified by its **Task ID**. It can have several runs. The `software-factory` design skill's "task" is a kind of work, which here is an **Operation**; its "run" matches a run here.

**Task ID**:
The identifier of a **Task**.

**Operation**:
A kind of work the factory performs on request: Implement, Explore, Review or Update branch. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md).
_Avoid_: task (a **Task** is one unit of work)

**Retry**:
A new run of the same task, started by reapplying `agent:implement` (or a manual dispatch of `implement`) after a run that ended before publication with a retryable end ([run-ends.md](docs/coordinator/run-ends.md)); some need new input first. It starts from the current `main` tip, archives the ended record and never reopens the ended run; reopening is recovery. A task has at most 3 runs, and a retried run that ends `failed` is itself retryable below that cap. An **Automatic retry** inside a run is not a Retry: it starts no new run and does not count against the cap.
_Avoid_: re-run, new attempt

**Run ID**:
Identifies one execution and correlates its diagnostics. A task ID identifies the work; a run ID identifies an execution of that work.

**Archived run**:
The saved record of a run that a retry superseded, kept unedited, with its run repository and evidence left where they were. It is evidence, never an unresolved record, and is not scanned by admission.

**State directory**:
The local directory holding saved run state, evidence and the lease. Runs for one repository in a state directory share one lease; runs for different repositories do not.

**Lease**:
The lock file in the state directory that lets one run at a time hold a repository. Runs for different repositories can overlap. A run with no repository, `prune` and `abandon` take a whole-directory lease, which excludes every other lease and is excluded by every one. A crash leaves it in place on purpose; an operator clears a stale one.

**Activity label**:
The coordinator-owned `agent:in-progress` label on a run's **Activity target**, with `agent:needs-attention` meaning a factory run on that item needs you. It reports managed executions (those in the canonical state directory) only; presence may be stale and absence proves nothing about other runs. See [docs/coordinator/issue-activity.md](docs/coordinator/issue-activity.md).

**Activity target**:
The item a run's activity labels are written to. Implement, a manual task and Explore target their source issue (an Implement run also labels the pull request it published, though its activity target stays the issue); a Review targets the pull request it reviews. Distinct from the **Source association**. See [docs/coordinator/issue-activity.md](docs/coordinator/issue-activity.md).

**Request label**:
An operator-applied label asking the factory to perform one operation: `agent:implement` or `agent:explore` on an issue, `agent:review` or `agent:update-branch` on any open same-repository pull request. The factory consumes the request when it starts handling it, and saved run state determines eligibility. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md).
_Avoid_: trigger label, queue label

**Model selection**:
The provider and model a run requests. An Implement or Explore request may choose it with a `Model:` entry in its **Provenance footer**, and only a value on the coordinator's reviewed allowlist is accepted; with no entry the operation's default applies. See [ADR 0017](docs/adr/0017-a-request-chooses-its-model-from-a-reviewed-allowlist.md).
_Avoid_: model choice, agent, model alias

**Provenance footer**:
The last non-blank line of a request issue's body: visible entries that say where the request came from and how to run it. The coordinator reads it only after the trusted-author check, and acts only on `Model:` (**Model selection**) and `Explore prompt:` (**Review issue**).
_Avoid_: signature, metadata block, hidden marker

**Review issue**:
An `agent:explore` request issue whose **Provenance footer** names a factory_ops job and asks for an architecture review of the repository. Its body may list earlier proposals and recently examined areas, which the agent reads as untrusted data. The host closes it after a successful review, so an open one is still running or stuck ([explore.md](docs/coordinator/explore.md#closing-the-review-issue)).
_Avoid_: review request (`agent:review` is a pull request review)

**Architecture candidate**:
One strong deepening opportunity an architecture review proposes: a title, the problem and its evidence, two or three options with trade-offs, and open questions, with no verdict. A report holds at most two. The host files each as its own issue ([explore.md](docs/coordinator/explore.md#candidate-issues)).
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
The normalized source repository and issue a run is explicitly tied to. Only explicit input supplies it; a task name, text, PR number or report destination never does. It is not the label target of a Review: that is its **Activity target**.

**Operator abandonment**:
An operator's local, audited decision that a stranded execution is retired (`abandon`). It blocks execution recovery of that attempt. Managed admission treats a record with trustworthy abandonment evidence as resolved, while other unresolved records of the same repository keep blocking. It is not proof that processes or cleanup stopped, and it touches no label or report: the operator removes a stale activity label in GitHub.

**Writer identity**:
The GitHub identity a run writes with: `github-app` (an installation token the run minted for the GitHub App, login `<slug>[bot]`; the writer of every factory run and the only unattended writer), `explicit-credential` (an attended run's `FACTORY_WRITER_TOKEN`) and `gh-fallback` (an attended run's current `gh` login), both only for runs outside the factory user, or `none` (`--no-writers`). It is recorded with the run, never with the token; see the canonical [writer identity rule](docs/coordinator/writer-identity.md).

**Writer session**:
The GitHub write access a run holds while it runs: its writer identity plus the means to act as it. It lasts only for the run and is never recorded; a resumed run opens a new one.
_Avoid_: writer access, writer credential (for the whole capability)

**Trusted author**:
The author of text a model may read: a GitHub `author_association` of OWNER or COLLABORATOR, or the factory's own App (its `<slug>[bot]` login on a Bot account, the run's `github-app` writer identity). Only trusted authors' text reaches a model: comments by anyone else are dropped and reported by author, and a request (an issue or pull request, or the source issue of a review) written by anyone else is refused.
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
The `explore` command: an investigation of an existing issue that posts an evidence-backed report as an issue comment. Its experimental edits are disposable; it delivers no commits or pull requests. A **Review issue** runs it with the architecture-review prompt and gets the same kind of report; the host then files its **Architecture candidates** as issues.

**Explore verdict**:
The advisory judgement an ordinary Explore gives about its issue, one of six values, `easy-call` (the right change is clear, nobody would reasonably disagree with any decision in it, it is a two-way door, and its pull request needs only a glance; a one-way door is never `easy-call`), `needs-decision` (the owner must decide something: scope, a name, a policy, a trade-off, or whether the work is still wanted), `needs-info` (facts only the reporter has), `blocked` (it waits on something outside this repository), `resolved` (everything the issue asks for is already in the code, each requirement cited with its file and line; anything remaining rules it out) or `stale` (the premise no longer holds, or only part of it does; the claim that failed and what remains are named). Each names one next action: review the pull request, decide, ask the reporter, wait, close as completed, or rewrite or close. Saved results carrying the retired `needs-a-human` still render as written. It is distinct from the `needs-human` run status, which says how a run ended, not what the issue needs. An architecture review gives none. A `needs-decision`, `resolved` or `stale` verdict adds the `needs-decision` label; no other verdict adds a label.

**Out-of-scope reference**:
A linked reference in an Explore discussion whose repository differs from the run's own (compared case-insensitively). It is never fetched. It is recorded with status `out-of-scope`, distinct from `read` (the complete reference loaded, a linked issue reduced to its useful fields) and `inaccessible` (a fetch failed), and appears in the report's limitations.

**Baseline**:
The checks re-run on the starting commit, in a throwaway worktree, when a check fails. Its results label each failure.

**Attribution**:
The label a failed check gets from comparing head to the baseline, by check name. Only these values exist: `introduced` (fails at head, not at the baseline), `pre-existing` (fails at both), `unknown` (no baseline result can vouch for it; carries a reason).

**Hook gate**:
The verification that re-runs the repository's `commit-msg` and `pre-commit` hooks, taken from the starting commit, over every commit the model made. A tracked `commit-msg` hook runs in Seatbelt with the target's setup applied; the rest runs on the host. A rejection means a hook was bypassed.

**Correction**:
The phase in which the model fixes `introduced` and `unknown` check failures, hook-gate rejections and blocking review findings. All correction sites in a run share one budget.

**Repair turn**:
The one model turn that resumes a pull request review's fix turn's own session, to repair configured checks that its fix commits broke. Its reply is not read; the checks run again on its commit. Not a **Correction** (no shared budget) and not a **Correction turn**.

**Source-git guard**:
The control that keeps model phases from changing the run repository's git data other than the task branch: read-only mounts prevent, ref snapshots detect. A detected change ends the run `failed`.

**Continuation**:
The one extra model turn, resumed in the same session, that a phase gets when its result was missing or invalid.

**Correction turn**:
The one further model turn, resumed in the same session after the Continuation (a separate budget), that a phase gets when something in its result or its work still needs the model, such as pull request text that breaks a rule, uncommitted work or owed screenshots that are missing. It runs before any GitHub write, is recorded in the run state and does not count against the task's runs. Distinct from the **Correction** phase, which fixes check failures.

**Rendered pull request body**:
The pull request body the coordinator writes from the model's summary, evidence and merge-danger strings: it supplies the three template headings, in order, and normalizes a leftover closing directive, so the model cannot supply, omit or reorder a heading.

**Review screenshots block**:
The coordinator-owned part of a pull request body that shows the latest review's screenshots, with the commit they were taken at. The coordinator rewrites it after each review that publishes screenshots. The model writes the rest of the body; the coordinator writes only the footer and this block.

**Standards review**:
The review stage that checks a change against the repository's documented rules and a baseline of code smells. It is distinct from correctness (does the code work and is it safe) and spec (does it do what was asked).

**Publication**:
Pushing an approved head to its remote and creating, updating and readying the draft pull request for it, through the writer identity.

**Factory marker**:
The coordinator-owned text in a pull request body or comment that ties it to one run, so retries find and reuse it instead of duplicating it.

**Review replay**:
A review run that re-runs the whole review on a pull request's head, open, closed or merged, and writes nothing to GitHub. It exists to measure a change to the review against fixed pull requests. It is not an `explore publish` replay, which publishes a retained Explore report to GitHub.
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
The coordinator-written line at the top of the review comment, above the **Review summary**, naming the matched paths when a required screenshot set is still empty after the **Correction turn**. The **Review summary** stays the reviewer's own text.

**Review details**:
The reviewer's full unverified account behind the review summary, covering its findings, their evidence and what was checked.

**Review finding**:
One structured problem a reviewer returns in its `reviewed` result, with an axis (`standards` or `spec`), a severity (**Required finding** or **Optional finding**), a **Mistake type** and a **Disposition**. The coordinator validates it and decides the gate from it. "Finding" stays off **Architecture candidate**.

**Suspicion**:
A **Review finding** of a pull request review that the reviewer neither reproduced nor fully traced (not `confirmed`). It is never fixed unless the **Settle turn** confirms it, and it never holds the pull request.

**Implement review**:
The review that ends an implement run ([ADR 0021](docs/adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)). It asks whether everything the issue asked for is there. It has no settle turn. A pull request review asks how the change could break.

**Settle turn**:
The turn of a pull request review, between the list and the fix, that resumes the review's session with the numbered **Suspicion**s and gives each one answer: `confirmed`, `ruled-out` or `blocked`. Only a confirmed one is fixed.

**Required finding** / **Optional finding**:
The severity of a **Review finding**. Required: a correctness bug, a deviation from the spec or an acceptance criterion, or a break of a written rule in the repository's coding standards. Optional: anything else, such as a simplification. A required finding is never declined; an optional one never holds the pull request.

**Mistake type**:
The kind of mistake a **Review finding** is, from a closed list of ten: duplication and readability, missing or vacuous test, docs, comments or pull request text out of step, wrong logic or performance, request point not met, unhandled input, missing interaction or visual state, rule or scope not followed, format or lint, and `other`.

**Disposition**:
What the reviewer did about a **Review finding**: `fixed`, `declined` (with a reason; optional findings only) or `unresolved` (with a reason). A confirmed required finding left unresolved keeps the pull request a draft and ends the run `needs-human` (`unresolved-findings`).

### Ratchets

**Ratchet**:
A rule enforced so that its violations may never increase: new violations fail, existing ones are tolerated up to their allowance, and fixed ones may not return.
_Avoid_: baseline (that term means the checks re-run on the starting commit)

**Allowance**:
The checked-in count of violations a ratchet tolerates, per file and rule. It only ever shrinks: fixing violations never requires editing it, and it is tightened separately after the fix reaches the default branch.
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
What a saved record's end means, read once from its status, its reason kind and whether its review result was unreadable. It holds no wording. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Run record**:
What an ended Implement, Review or Explore run did, as closed, versioned facts composed from the saved record only. It closes the ended-run report (the Explore report comment for Explore) and is in the CLI summary, so a run can be read without Actions logs; its fields hold closed values only, never model text ([coordinator README](coordinator/README.md#run-record)).

**Stop category**:
Why a run stopped, one per record: `completed`, `human-question`, `factory-fault`, `check-failure`, `infra-auth`, `timeout` or `refusal`. Each end's category is in [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**human-review**:
The success handoff: the factory finished its own steps and a human takes it from here. It is distinct from `needs-human` (the factory stopped before finishing), and exit 0 does not always mean a ready pull request. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Handoff tier**:
An advisory label on an implement run's `human-review` end, `fast-lane` or `full-review`, saying how closely the operator needs to read its pull request, with the facts that decided it. A fact that cannot be known makes it `full-review`. Review-only runs carry none. It merges nothing: the operator still merges every pull request.
_Avoid_: risk tier, review tier

**fast-lane**:
The handoff tier for a pull request that needs only a glance. The review verdict was readable, the reviewer committed nothing, no changed path is sensitive or binary, and the change is under the repository's line limit or touches only its configured lint/config paths.
_Avoid_: low-risk, safe

**full-review**:
The handoff tier for every other implement run's `human-review` end, including any whose deciding facts cannot be known.

**Sensitive path**:
A path whose change always makes the handoff tier `full-review`, whatever the change's size: the factory's built-in list plus any a repository adds. A repository cannot remove one.

**Reason kind**:
Why a `needs-human` or `checks-failed` run ended, saved once when the run ends. Every `needs-human` or `checks-failed` end carries exactly one reason kind. A `failed` end carries one only when it is a fault of the factory (a fault kind). The kinds of each status are in [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**needs-human**:
The run stopped before the factory finished its own steps, at a point where only a human can decide how to continue, and nothing it produced is lost. It is distinct from `failed` (the factory broke or the work did not happen) and from `human-review` (the success handoff). Every `needs-human` end carries a reason kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**checks-failed**:
The deterministic checks fail in a way correction cannot or may not fix. Nothing is published for it unless a draft pull request already exists. Every `checks-failed` end carries one reason kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**failed**:
The factory broke or the work did not happen: a thrown error, a phase that failed, a guard that tripped, or a missing result after the resume. One that is a fault of the factory (the model returned something the factory could not use) names a fault kind. See [docs/coordinator/run-ends.md](docs/coordinator/run-ends.md).

**Automatic retry**:
One repeat, inside the same run, of a phase that stopped on a transient fault. A transient fault is a cause from a closed list (`provider-rate-limit`, `provider-outage`, `network`, `runner`), matched by a code at its origin; everything else is deterministic and ends the run as it did before. It happens at most once per run, and only for a phase that left no work behind. It starts no new run, so it is not a **Retry** and does not count against the cap of 3 runs. See [ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md). The writer session's repeat of one idempotent `gh` call that GitHub failed with a 5xx is not an Automatic retry ([ADR 0009](docs/adr/0009-github-requests-operations-coordinator-decides.md#amendment-a-github-5xx-on-an-idempotent-call-is-retried-inside-the-call)).

**readiness-complete** and **triage**:
Legacy terminal statuses carried only by old readiness records. No new run produces them; both remain readable and exit 0.
