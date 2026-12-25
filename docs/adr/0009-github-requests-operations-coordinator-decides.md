# GitHub requests Implement, Explore and Review; the coordinator decides

Status: implemented in #288–#289; a fourth operation is added by [the amendment of #1131](#amendment-a-fourth-operation-update-the-branch-of-a-pull-request). The rejection of a GitHub App writer identity is superseded by [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md) (#614). Revisit if the factory gains another operator, another host, or a reason to run unattended work outside this account.

## Context

The operator wants to request factory work from GitHub (a phone), first by manual dispatch and later by labeling an issue or factory pull request. The factory is one operator's private repository on one Mac. The coordinator already owns admission, the lease, task identity, cleanup, publication and reporting, and its label writes are best-effort projections of saved state ([ADR 0007](0007-canonical-only-activity-admission-refusal-and-local-abandonment.md)). [ADR 0002](0002-sandcastle-is-the-execution-layer.md) already keeps triggers as adapters around the coordinator.

## Decision

- **GitHub offers three operations and nothing else:** Implement and Explore on an issue, Review on a factory pull request. Manual dispatch and the request labels (`agent:implement`, `agent:explore`, `agent:review`) feed the same handlers. Coordinator internals (re-run, checks resumption, status, abandonment, label repair) stay CLI operations at the host.
- **GitHub Actions is transport and display, not an orchestrator.** One workflow runs on the operator-account self-hosted runner, which already holds the factory's model auth and canonical state directory, and calls the existing coordinator commands. It never uses the credential-free `cirunner` CI runner, never executes on GitHub-hosted runners, and never checks out pull request code into the job: pull request labels are handled from the default branch.
- **Saved run state is the only authority** on whether an operation may run. A label, event payload or workflow state is never proof that a start is safe; every request reaches the coordinator's ordinary admission and identity rules, so each operation keeps its own repeat semantics (a repeated Implement is refused by its task identity; Explore and Review produce a new execution each time).
- **Request handling is at-most-once with visible failures, not guaranteed execution.** The workflow validates the request and prepares its checkout first, then, immediately before invoking the coordinator, confirms with a fresh read that the request label is still present and removes it; if it cannot be removed, the job stops without invoking the coordinator. Duplicate deliveries therefore collapse, and no label state can start work twice. A request that fails or is refused after removal is reported in the failed run (and, for a routing refusal, on the issue: see the amendment of #728 below) and must be requested again; no reconciliation or retry exists to close this gap.
- **The workflow handles requests; the coordinator admits work.** The workflow checks only the request's shape (operation, issue versus pull request) and never reads saved state. Every operation takes the lease and goes through managed admission with an explicit activity target (see the [superseding decision of 2026-12-12](#superseding-decision-2026-12-12-729)). Review takes its source issue from the factory's saved state for the pull request's run, never from pull request text.
- **Nothing is retried, resumed or chosen on the operator's behalf.** (One bounded exception, a transient fault repeated once inside its run: see the amendment of #858.) Every outcome, including refusal, is reported with an explanation; follow-ups are deliberate operator actions. (One exception, an architecture review's candidate issues and the closing of its review issue: see the amendment of #896.)
- **Delivery uses GitHub's native concurrency queue.** No sweep, poller or reconciliation store. A request that expires in the queue while the host is offline was never started, so its label remains and the operator re-adds it.

## Considered options

- Consuming the label at coordinator acceptance: keeps a refused request labeled, but needs a coordinator change per operation and an exit code that separates refusal from failure; a red, explained run is an equally visible reminder.
- Handing jobs from `cirunner` into the operator account: reverses the deliberately credential-free CI boundary.
- A host poller or scheduled sweep: a daemon to watch, or an unreliable schedule, plus rules to tell a stale label from a fresh request.
- Exposing re-run, checks resumption and status through Actions: turns the workflow into a remote administration surface for coordinator internals.
- A GitHub App writer identity: not worth operating for one person; a fine-grained token suffices. (Superseded by [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md).)

## Consequences

- A request refused because work is already running or unresolved must be re-requested after the operator resolves it at the host.
- Outages longer than GitHub's queue limit require manual re-requests. Add automated reconciliation only if this becomes a real inconvenience.
- Workflow code from the default branch runs with the operator account's full access; this rests on the single trusted writer, which since [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md) means a single trusted operator and App key.
- Unattended label-triggered writes require [#1](https://github.com/relomy/software_factory/issues/1): they fail closed without the designated writer credential.

## Superseding decision (#236)

Reapplying `agent:implement` to an issue with a saved run is an explicit
request to recover an eligible implementation publication. The coordinator
reruns the required checks on the exact retained commit and reconciles the
branch, pull request, and outcome report. Otherwise it refuses the saved
request. Actions still acts as transport and display. Its summary supplies
bounded recovery instructions and a manual repair command when applicable.

## Superseding decision (retry of an ended run)

Reapplying `agent:implement` remains the only request for Implement, whether by label or by a manual `workflow_dispatch` of `implement`; both route by saved state in the same way. The coordinator routes it from saved state alone: with no saved record it starts the first run; with a `publication-started` event it applies the existing publication recovery guard first and either recovers publication or returns the existing refusal (see the `#236` decision); with a run that ended before publication with a retryable status it archives that run's record and starts a retry, a new run of the same task from the current `main` tip; with a running, human-review, published, abandoned or unconfirmed-cleanup record, or when the task has reached its run cap, it refuses with an explanation. The retryable statuses are `needs-human` with a question, and `checks-failed` whose failures are all pre-existing or whose setup failed on the starting commit. Other ended statuses, including `checks-failed` with `unknown` attribution, stay refused until a later decision.

A `needs-human` question requires a new issue comment compared with the saved request. For `checks-failed` with only pre-existing failures, either a new issue comment or a moved `main` tip is sufficient. The factory's own run reports do not count as new issue comments. A setup failure on the starting commit does not require new input. If new input is required and absent, the refusal tells the operator to post a comment on the issue and reapply the label. Publication recovery follows its existing guard regardless of the run cap or new input.

No new label is added. The reapplied label is the deliberate operator action the decision "Nothing is retried, resumed or chosen on the operator's behalf" requires: no event, schedule or workflow state starts a retry, and the choice among routes follows from saved state, never from model output. A retry resumes nothing from the ended run. The earlier decision that "a repeated Implement is refused by its task identity" no longer holds; it was already stale after `#236`. Actions remains transport and display and reads no saved state; the route is decided by the coordinator and reported in the run report and the job summary.

## Amendment (a blocked run retries like a question)

Operator decision of 2026-12-04 on [#731](https://github.com/relomy/software_factory/issues/731). A model that could not proceed now ends `needs-human` with reason kind `blocked`, not `question`; until then a blocker was reported as a question. The retryable statuses above therefore include `needs-human` with a blocker, and a `blocked` retry, like a question retry, requires a new issue comment compared with the saved request. Only the report wording and the retry basis name differ; the label and the refusal are the same.

## Amendment (an implementation's invalid PR text retries without new input)

Operator decision of 2026-12-05 on [#753](https://github.com/relomy/software_factory/issues/753#issuecomment-7438393928). An implementation whose pull request title or body fails validation now ends `needs-human` with reason kind `invalid-pr-text`, not `question`. It is a nondeterministic model mistake that a rerun can fix, not a decision. The retryable statuses above therefore include `needs-human` with invalid PR text from the implementation, and its retry, like a setup failure on the starting commit, needs no new issue comment. Invalid PR text from a reviewer's commit stays refused, because that run reached review (it now ends `failed`, see the amendment of #858 below).

## Amendment (a checks-failed end saves its reason kind)

Operator decisions of 2026-12-05 on [#777](https://github.com/relomy/software_factory/issues/777#issuecomment-7443903805). A `checks-failed` end now saves exactly one reason kind when the run ends, and retry reads it instead of deriving the basis from the last check attempt and the setup facts. The kind matches how retry treated the run before: `pre-existing` when no stage failed and every failure of the last check attempt was pre-existing; `setup-on-starting-commit` when setup failed on the starting commit before any implementation completed and the head is still that commit; `correction-budget-spent` when the correction budget was really spent; and `unknown-failures`, no retryable cause established, for every other end, a mix of pre-existing and unknown failures included. The retryable `checks-failed` statuses above are therefore those with reason `pre-existing` or `setup-on-starting-commit`; retry still checks the head and the implementation for a setup kind, and the new-input rules above are unchanged. `unknown-failures`, `correction-budget-spent` and a kind the code does not know stay refused. A record saved before these kinds keeps the derived basis, with the same answer as before.

## Amendment (retry widens to invalid-result, failed, abandoned and two checks-failed kinds)

Operator decisions of 2026-12-06 on [#221](https://github.com/relomy/software_factory/issues/221#issuecomment-7458750275). The retryable set of the "retry of an ended run" decision above also includes, through the same route:

- `needs-human` with reason `invalid-result` (it now ends `failed`, see the amendment of #858 below), `failed` (a source-git-guard stop included) and an abandoned record. These need no new issue input. An abandoned record is judged by its saved outcome: a `running` record that was abandoned is saved `failed`, so it retries; one that kept an ended outcome keeps that outcome's input rule. Unconfirmed cleanup still refuses first. A retry uses a new run repository and leaves the old one untouched, so a `sourceGitDiff` alone no longer refuses it; publication intent, a publication, a pull request review and a `review` history entry still do.
- `checks-failed` with reason `correction-budget-spent` or `unknown-failures`. These need a new issue comment, as a `question` retry does; a moved `main` tip alone is not enough. The refusal still tells the operator to post a comment, then reapply the label.

The decision's "abandoned ... record ... it refuses" and "Other ended statuses, including `checks-failed` with `unknown` attribution, stay refused" no longer hold. The cap of 3 total runs, every explicit-request requirement and every other refusal are unchanged (`correction-exhausted`, a record saved before reason kinds, an unrecognised kind, running, `human-review`, published, unconfirmed cleanup, publication activity or review reached, and the `unavailable-record` checks). Choosing a model on retry stays out of scope (#300). An automatic retry inside a run is decided in the amendment of #858 below.

## Amendment (a factory fault stops as a fault, and a transient one is retried once inside the run)

Operator decisions of 2026-12-06 on [#858](https://github.com/relomy/software_factory/issues/858#issuecomment-7461737358), D1 to D4 (the amendments of [#753](https://github.com/relomy/software_factory/issues/753) and [#221](https://github.com/relomy/software_factory/issues/221) above are changed where this one says so).

- **A fault of the factory ends `failed`, never `needs-human`.** A model result still invalid after the resume (implementation, correction, and review with a reviewer commit), and a reviewer's unusable pull request body, end `failed` with the reason kind `invalid-result` or `invalid-pr-text` (exit 1). The retryable list above therefore no longer names `needs-human` with `invalid-result`: that end is a `failed` end, retried without new input like any `failed` end, and refused once the run reached review. A record saved as `needs-human` with `invalid-result` before this change keeps that retry, on the same basis. An implementation's `invalid-pr-text` keeps `needs-human` and its retry without new input (#753): a rerun can fix it. A model `question` or `blocked` keeps `needs-human` and its retry. An unreadable review that left no reviewer commit stays `human-review` with a draft pull request, and the run record flags the fault.
- **An automatic retry inside a run is not a decision made on the operator's behalf.** "Nothing is retried, resumed or chosen on the operator's behalf" is about choices: which request to run, which input to change, whether to start another run. Repeating a step that failed for an infrastructure cause, with identical input, chooses nothing. The retry is bounded:
  - Only for a **transient fault**: a closed list of causes, matched by closed codes at their origin, never by reading an error message: a provider rate limit or outage ([#304](https://github.com/relomy/software_factory/issues/304)), and a network or runner fault. Everything else is deterministic and gets no retry.
  - At most one retry per run, and only within the run's deadline and while it is not aborted.
  - Only before the run's first GitHub write, or for an idempotent step. A model or checks phase writes nothing to GitHub and, when the run repository's task workspace is as the phase found it (its head unmoved, its worktree clean, read from git and not from the thrown error), repeats cleanly, so it may be retried; a workspace that cannot be read is not known to be clean. Publication, the review comment and the report are never retried.
  - Every retry is recorded in the run state (`automaticRetries`: phase, failed attempt, cause, time), named in the ended-run report and the CLI summary, and left for the run record ([#859](https://github.com/relomy/software_factory/issues/859)) to carry.
  - It starts no new run: it does not count against the cap of 3 runs, and it resets no state (the failed attempt stays in the history; the next attempt is a new entry).
  - A second transient fault, or any deterministic fault, stops the run `failed` with its error, as a thrown error did before.

## Amendment (a GitHub 5xx on an idempotent call is retried inside the call)

Operator decision of 2026-12-13 on [#1007](https://github.com/relomy/software_factory/issues/1007#issuecomment-7665857686), for [#972](https://github.com/relomy/software_factory/issues/972). The unattended writer session repeats one `gh` call that GitHub failed with a 5xx, at most twice, before it stops access ([writer-identity.md](../coordinator/writer-identity.md)). This is not an automatic retry in the sense of the amendment of #858 above:

- **Its scope is one request, not a phase.** It repeats the same call with the same input. It chooses nothing, starts no new attempt of a phase and starts no new run. It does not count against the one automatic retry per run or the cap of 3 runs, and it is not saved in `automaticRetries`. The closed list of transient causes is unchanged.
- **Only an idempotent call.** That is a read, a `gh api` PUT or DELETE, or an activity label add. The receiver sends a forwarded request's label DELETE once because replaying it could consume a newer label event. A comment post, any other POST, a PATCH and a GraphQL call are never retried, because a second POST can duplicate a comment. So "Publication, the review comment and the report are never retried" still holds.
- **Bounded.** It makes two retries, after 1 and then 3 seconds, and none once the call is aborted. A 5xx that persists stops access as before.

## Amendment (a routing refusal leaves one issue comment)

Operator decisions of 2026-12-06 on [#728](https://github.com/relomy/software_factory/issues/728). The decision that a request "refused after removal is reported in the failed run" is kept, and a refusal of an Implement request by the coordinator's saved-state routing (a retry refusal, or a publication-recovery refusal) is also reported on the issue. The App posts one short comment on the issue, naming the closed refusal code, its reason and the next action. The request label stays removed ("consume before invoking" is unchanged), so the operator reapplies it after the next action. The comment is posted on every such refusal on a served repository, whether the request came by label or by manual dispatch, because the coordinator routes both alike and does not know which consumed a label. A refusal at the gate (a repository without the App or without a valid `.factory.json`) happens before any GitHub write and still leaves no comment. So does a refusal raised before routing has its inputs (the issue or the `main` tip could not be read, or the saved record could not be read): the step summary records it as `routing-input-unavailable`. A lease conflict also leaves no comment: label requests queue in the job-level concurrency group, so only a run the operator started on the host can hold the lease, and the step summary records the conflict.

- **One comment per request.** The comment carries a hidden factory marker naming the task, the saved run the request was refused against and the refusal code. If a comment with that marker is already on the issue, none is posted, so a repeated label does not stack comments. A different saved run or code is a new request.
- **No second write path.** The comment goes through the run's own writer session, which is open before routing. If the session cannot open, or the post fails, no other write is attempted: the job fails, and the refusal is recorded in the step summary as before.
- **Not new input.** Retry's new-input rule ignores the refusal comment, as it ignores the factory's run reports; otherwise the refusal for "no new input" would itself supply the input.

## Amendment (the host files an architecture review's candidates)

Operator decisions of 2026-12-06 on [#891](https://github.com/relomy/software_factory/issues/891), built by [#896](https://github.com/relomy/software_factory/issues/896). For the architecture-review variant of Explore only, the host may file follow-up issues and close the request issue, because filing candidates is the purpose of the review.

- After the report is published on a normal end, the host files each proposed candidate (at most two) as its own top-level issue under the run's writer identity, labelled `needs-triage` (and, since 2026-12-21, the `architecture` topic label; see [explore.md](../coordinator/explore.md#candidate-issues)). The agent never touches GitHub.
- No candidate is labelled `agent:implement`: filing starts no work. The operator discusses each one and takes any further step.
- Each issue ends with a footer the host builds from run facts ([explore.md](../coordinator/explore.md#candidate-issues)).
- Once every candidate is filed, or when there is none, the host closes the review issue, so an open one is still running or stuck ([#898](https://github.com/relomy/software_factory/issues/898)).
- A filing or close that stops short is completed only by the operator's `explore publish` ([#897](https://github.com/relomy/software_factory/issues/897)).
- Ordinary Explore creates and closes no issue. A deadline, failed or unpublished run files nothing and leaves the issue open.

"Follow-ups are deliberate operator actions" otherwise stands.

## Superseding decision (Review any open same-repository pull request)

Review accepts any open pull request whose head and base GitHub confirms are in the same repository, regardless of branch names or base branch. If a run marker exists, the coordinator verifies its saved publication against repository, PR number and head branch before starting. An unmarked PR is eligible. Both CLI entry points share this boundary. Label-triggered requests retain the repository-owner and `agent:review` gates.

Each accepted request creates a fresh run pinned to the current PR head while checks and setup come from the current base tip. Explicit source association remains separate from PR text: `review --pr` inherits a verified saved association; `run --review-pr` uses explicit source input. Without one, the run records `missing-association`, takes the lease, and skips managed admission and issue labels. (The preceding sentence is superseded: see the [superseding decision of 2026-12-12](#superseding-decision-2026-12-12-729).) PR text and closing directives never create issue activity.

Review may push fixes only with its expected-SHA guard. For human- and delegate-opened PRs it preserves the full description and draft state; the verdict and verification are in a review comment. Verified factory publications keep their existing body updates and automatic readiness. Eligibility refusals use exit 4 with closed codes `not-open`, `cross-repository` or `unverified-marker`, before lease or run creation. Label-triggered Actions maps only this refusal to a successful explained job; manual dispatch remains red. Operational failures remain exit 1.

## Note 2026-12-05 (#799)

[ADR 0016](0016-factory-runs-execute-as-the-factory-user.md) supersedes this ADR's choice of account: factory runs execute as the factory user, not the operator account. The "operator-account self-hosted runner" and "operator account's full access" wording above is history.

## Amending note 2026-12-06 ([#900](https://github.com/relomy/software_factory/issues/900))

The receiver, the one workflow of the Decision above, is moving from this repository to the private `factory_ops`, so that `software_factory` can become public with no self-hosted runner registered to it ([spec](https://github.com/relomy/factory_ops/issues/93)). The move is staged. Until a repository is moved over, its requests are still handled by `factory.yml` here, and this repository's own request labels start that workflow directly. After the move:

- The receiver is `factory.yml` in `factory_ops`, on the factory user's runner, and takes only `workflow_dispatch`.
- This repository's request labels reach it through a forwarder, like any other served repository's. A forwarder runs on a GitHub-hosted runner and only dispatches. The receiver still never runs on one, and neither checks out pull request code.
- Default-branch-only execution holds: the receiver runs the coordinator from `main` of the factory user's own `software_factory` checkout.
- Once the receiver is dispatch-only, a manual dispatch for this repository needs the request label present (`scripts/forwarded-request.ts`). A labelled Review that is refused as ineligible fails the run instead of succeeding with an explanation (`factory.yml` in `factory_ops`), so the earlier text about that stops being true after cutover.

## Amending note 2026-12-06 ([#932](https://github.com/relomy/software_factory/issues/932))

A private repository that sets `FACTORY_FORWARDER_RUNS_ON` runs its forwarder on its CI runner; see [ADR 0018](0018-a-repository-variable-chooses-the-forwarders-runner.md).

## Superseding decision 2026-12-12 (#729)

Operator decisions on [#729](https://github.com/relomy/software_factory/issues/729), built by [#989](https://github.com/relomy/software_factory/issues/989). This supersedes the part of "Review any open same-repository pull request" that kept a Review's activity off the pull request.

- **A Review labels the reviewed pull request and needs no source issue to be managed.** Its saved activity target is the pull request (see [ADR 0007](0007-canonical-only-activity-admission-refusal-and-local-abandonment.md#superseding-decision-2026-12-12-729)), so it takes managed admission and writes `agent:in-progress` and, when it ends `failed` or `needs-human`, `agent:needs-attention` on that pull request. This holds for a human- or delegate-opened pull request too. The source association still comes only from explicit input or a verified saved one, and never from pull request text, but a Review no longer needs one to be managed. The other visible skips (alternate state directory, unverifiable scope, fixture runner) still apply.
- **`missing-association` stays only for runs with no target.** A `run --task` with neither `input.sourceIssue`, `--source-issue` nor a review target still executes with a visible skip. So does a Review whose pull request target cannot be resolved: it never falls back to the source issue (`resolveActivityTarget`).

## Amendment (an implement request on an issue with an open blocker is refused)

Maintainer decisions of 2026-12-15 on [#923](https://github.com/relomy/software_factory/issues/923). Run admission refuses an Implement request on an issue that GitHub's native "blocked by" relationship marks as blocked by an open issue, before any model work, and posts the refusal comment of the amendment above under the closed code `open-blocker`. No retry, no fallback.

- **Native relationship only.** "Blocked by #N" text in the issue body does not count, because text is ambiguous. The list endpoint `issues/{n}/dependencies/blocked_by` is read and filtered on `state == "open"`; the `issue_dependencies_summary` count is not used because it lags a newly added blocker. A blocker in another repository counts while it is open.
- **Fail closed.** A blocker read that fails or is not authorized (a blocker the App cannot read included) refuses the request under its own code, `blockers-unreadable`.
- **Every implement run.** The check also applies to a retry, which is a new run (ADR 0010). Publication recovery is not checked: it publishes only work that already passed admission.
- **Explore is not refused.** Explore never goes through run admission, and exploring a blocked issue is useful.

## Amendment (a fourth operation: update the branch of a pull request)

Owner decisions of 2026-12-17 and 2026-12-22 on [#1131](https://github.com/relomy/software_factory/issues/1131). The coordinator gains a fourth operation, `update-branch --pr N`, which merges a pull request's base into it. The first slice is the coordinator command, run by the operator on the host; the `agent:update-branch` label and its forwarder followed in [#1367](https://github.com/relomy/software_factory/issues/1367) (below), and any schedule that requests it is a separate issue.

- **The "three operations and nothing else" decision now reads four.** Implement and Explore on an issue; Review and Update branch on a pull request. Update branch accepts the pull requests Review accepts and refuses the rest with the same codes (`not-open`, `cross-repository`, `untrusted-author`, `unverified-marker`). It takes the lease and, from #1367, managed admission: it sets `agent:in-progress` while it runs and removes it at every end, sets `agent:needs-attention` when it ends `needs-human`, `checks-failed` or `push-rejected` and clears it when it ends `updated` or `up-to-date`, through the activity tracker Review uses.
- **A merge commit, never a rebase or a force-push.** The base tip and the pull request head are read once at the start. A head that already contains the base tip ends with a comment, no model and no push. A clean merge runs no model. A conflict runs one model phase that edits files and nothing else; the coordinator makes the commit. Every merge commit is checked (setup and checks of the target, from the base tip) before it is pushed, and its parents must be exactly the head and the base tip read at the start.
- **When the model is unsure, it stops and asks.** It answers `needs-human` with the file and the choice to be made; nothing is pushed, the pull request gets `agent:needs-attention`, and the comment carries the question. A conflict marker or an unmerged path left in the resolution, a file changed outside the conflict, and failing setup or checks end the same way.
- **When the push is rejected, the run reports and flags.** The push carries a lease on the head read at the start, so a branch that moved during the run is refused and its new commits are untouched. No second branch and no second pull request is opened.
- **Workflow files stop the run before any model phase.** The App has no Workflows permission ([ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md)), so a merge that would bring `.github/workflows/` changes into the branch ends `needs-human` and names the files.
- **The run record names the operation** (`update-branch`) and says whether a conflict was resolved and pushed, so a later step can start a Review from it. A Review is not started by this command: the comment says to apply `agent:review`.
- **Not decided here.** A scheduled job that requests the update for open factory pull requests that conflict with their base is a separate decision and needs its own ADR, because it adds a poller to a design that has none.
- **The label (#1367).** The owner applies `agent:update-branch` to an open same-repository pull request, and the forwarder starts `update-branch --pr N` on the factory host with Review's authorization (owner sender, same-repository head and base, then the coordinator's author check). The App writes with Review's permissions. No automatic Review follows a resolved conflict: the comment tells the owner to apply `agent:review`.

## Amendment (a refusal the owner must act on also leaves agent:needs-attention)

Owner decision of 2026-12-25 on [#1417](https://github.com/relomy/software_factory/issues/1417). The Discord issue alert reads only `needs-decision` and `agent:needs-attention`, so a refusal of an Implement or Explore request that the owner must change something for before the same request can succeed (such as `model-not-allowed`) adds `agent:needs-attention` to the issue, beside the comment of the amendment "a routing refusal leaves one issue comment". So does a refusal because the factory could not read an input, since nothing retries the request (`routing-input-unavailable`, `blockers-unreadable`); when routing itself cannot read the saved record, the issue or the `main` tip, the label is the only write and there is still no comment. A refusal that only has to wait (`running`, `open-blocker`) adds no label, and a refusal never touches the labels of a run in progress. This replaces "No second write path" for that one label: it goes through the same writer session as the comment, and a failed write only warns with the manual repair, so the refusal is still reported in the failed run. `docs/coordinator/run-ends.md` shows the label each code leaves.
