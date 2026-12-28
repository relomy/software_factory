# Issue activity label

For a stranded execution, inspect and stop the work, copy the `status` suggestion, replace its reason placeholder and run it. An evidence reference is optional; see the [operator procedure](../../coordinator/README.md#abandoning-a-stranded-execution).

A direct `run --issue` execution, a manual task, a supported engine resume and an `explore` investigation each add the coordinator-owned `agent:in-progress` label to their explicit source issue. A PR review adds it to the pull request it reviews (the [activity target](#entry-paths-and-the-activity-target)); an Implement run also adds it to its own pull request once it opens the draft ([below](#the-pull-request-of-an-implement-run)). Each adds the label once the agent can start real work (the execution is accepted after all pre-work and just before its first model turn), and removes it during finalization from saved end facts (a saved terminal outcome, or an Explore record's final-end evidence). This page is the reference for what that label does and does not mean; [ADR 0007](../adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md) records why it is canonical-only, why admission refuses unresolved records and why abandonment is local. Terms are in [GLOSSARY.md](../../GLOSSARY.md); the lease is in [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).

## What the label means

- It describes managed executions in the running user's canonical state directory only. It is not global factory status.
- **Canonical-only.** "Managed" means the run's state directory is the canonical one (the default, `~/.local/share/software-factory/coordinator/`) by physical identity. An absolute path, relative path, parent traversal (`..`) or ancestor symlink that reaches the same directory is the same directory and shares its lease. A genuinely different `--state-dir` is unmanaged.
- **Presence may be stale.** A crash, an unreachable GitHub or a lost response leaves the label in place until a later fresh attempt, or until the operator removes it by hand ([manual label repair](#manual-label-repair)).
- **Absence proves nothing.** It does not show that no work exists, that the process or its descendants stopped, or that another host or unmanaged run is idle.
- **Unmanaged overlap is allowed.** An unmanaged run for the same issue may execute at the same time and keep running after the canonical label is removed. The label never restricts execution.
- **Coordinator-owned labels.** The factory owns `agent:in-progress` and
  `agent:needs-attention`, which means a factory run on this item needs you. Which end sets or clears which label, and on which item, is in the table in [run-ends.md](run-ends.md). Accepting an implementation or
  publication recovery, or starting a Review, clears attention. `update-branch` does not clear it at admission, and removes it at a clean end only when an earlier `update-branch` run set it ([below](#update-branch-runs)). It adds and removes labels by name,
  preserves unrelated labels, and expects both labels to be provisioned once
  on the repository. A missing label produces a best-effort warning and does
  not stop unattended GitHub access. `npm run onboard -- <owner/repo>` creates
  them (and the factory's other labels) once per repository; to create them by hand:

  ```sh
  gh label create agent:in-progress --repo owner/name
  gh label create agent:needs-attention --repo owner/name
  ```

  At finalization, the coordinator attempts to set `agent:needs-attention`
  whenever the saved outcome calls for it, even if it could not confirm
  removal of `agent:in-progress`. After a GitHub 403 or 5xx stops access, the
  writer still permits the run to observe its activity target, remove
  `agent:in-progress` and set `agent:needs-attention`
  ([writer identity](writer-identity.md)). If another writer
  failure stops access (a 401, a credential rejection, an expired token, a hook
  failure), or that cleanup fails, correct the labels by hand in GitHub after
  `status` shows the execution ended ([manual label repair](#manual-label-repair)).

## Direct invocation

```sh
node coordinator/cli.ts run --issue 123 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

In a direct run, the normalized source repository and issue (`sourceAssociation` in run state) come only from `--issue`; task names, titles, text, report destinations and pull request numbers never supply it. It is saved independently of where reports go, so a different report destination does not change which item is labeled.

Writers follow the established rule ([docs/coordinator/writer-identity.md](writer-identity.md)): the GitHub App for every factory run; for an attended run outside the factory user, `FACTORY_WRITER_TOKEN` when supplied, otherwise the operator's `gh` login. The writer mode and resolvable login are recorded in run state and the ended-run report. The label is changed host-side; the credential never enters a model environment, a shell expansion or a saved diagnostic.

The GitHub operations are: list the issue's labels (all pages), check that the repository label exists, add the named label (`POST .../issues/{n}/labels` with `{"labels":["agent:in-progress"]}`, which appends) and remove the named label (`DELETE .../issues/{n}/labels/agent%3Ain-progress`). The token needs Issues (or Pull requests) write access to the repository. A 404 on the repository-label existence read is reported with its `gh label create` command and does not close unattended GitHub access. A 404 on add includes setup guidance; a 404 on remove may mean the label is absent from the issue. Other GitHub failures keep their existing behavior.

## Visible skips

A run that does not report activity says so on stderr, saves `activity.policy: "skipped"` with a `skipReason`, and shows it in the JSON summary. Execution, resume and publication proceed exactly as without the feature, and no label credential is looked up for the skip.

| `skipReason`                | When                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `alternate-state-directory` | `--state-dir` names a directory other than the canonical one                                                                                    |
| `scope-unverifiable`        | the directories' identity could not be inspected; nothing is guessed                                                                            |
| `no-writers`                | `--no-writers`: no GitHub writes, scope and publication unchanged                                                                               |
| `fixture`                   | the fixture runner                                                                                                                              |
| `missing-association`       | no activity target: a task run that names no source issue, or a Review whose pull request target cannot be resolved (see the entry paths below) |

An absent canonical directory is not created just to skip an alternate run.

## Lifecycle

1. Under the lease, scope and admission are decided (below).
2. Pre-work runs first: run repository initialization (including the hooks reproducibility check), issue and discussion loading, reference loading, runner creation, workspace setup, the API-key preflight and the sandbox probe. A run that fails here is never accepted: it saves its ordinary failed outcome and report, records no activity facts and adds `agent:needs-attention` to the issue, since its request is consumed and nothing retries it; it never adds `agent:in-progress`. A missing generated hooks directory fails here with the fix, `npm run setup` in the source checkout; hooks are never regenerated. One exception: a run whose [task branch reservation](run-lifecycle.md#branch-reservation) failed with no branch on the remote is accepted first and then ends `failed`, so the issue loses `agent:in-progress`, gains `agent:needs-attention` and the report is posted.
3. The runner then announces it is ready for its first turn (where `boundary.modelInvoked` is set), and the run is accepted and saved with its `sourceAssociation`, `activity.policy` and a fresh `activity.attempt`. A runner with no pre-work of its own (the fixture runner) is accepted just before it runs. A crash after pre-work and before acceptance leaves a `running` record with no activity facts and no label ever added; admission still treats that record as unresolved, so ADR 0007 is unchanged.
4. Only then is the label added, within a fixed 10-second budget.
5. At every saved terminal outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`) the existing terminal save and report happen first. The runner then closes, and the label is removed from the saved outcome, all still under the lease; the lease is released in a `finally`.
6. If the terminal outcome could not be saved, nothing is removed: the saved record still says `running`.

An accepted engine resume (`--resume-checks`) is a fresh attempt: its correlation is new, `activity.sync` starts empty, and the earlier attempt's activity (with its end and removal evidence) moves to `activityHistory` and the events. An old terminal or confirmed-removal checkpoint therefore never counts for the resumed attempt.

## The pull request of an Implement run

On a factory pull request, `agent:in-progress` means the factory is still working on it; no label means the job has ended, and `agent:needs-attention` means it stopped and needs you.

- **Opening.** An Implement run adds `agent:in-progress` to its pull request as soon as the draft is saved. The pull request is the one in the repository its saved URL names, which is the checkout's, not the source issue's when a task names an issue in another repository. The issue keeps its own label as above. A failed write warns and changes nothing else.
- **Ending, no review follows.** A run that no automatic review follows (a local run, a run held for the owner with `needs-human`, a run whose pull request the review ledger already lists, a recovered publication) removes it from the pull request when it ends.
- **Ending, a review follows.** A `human-review` end whose pull request is not in the receiver's review ledger is followed by the automatic review (`scripts/auto-review.ts plan`). The label then stays on the pull request with no gap (a later attempt that finds its draft already published opens none, so it puts the label back at its end), the run's report says implementation is done and the automatic review is still to come (it says "Ready for review" only when none follows), and the Review removes the label when it ends, whether it succeeds, holds the pull request, fails or times out. A Review still starts on a pull request that already has the label: the label never gates a run.
- **Attention.** An Implement run that ends needing the owner after it opened the pull request sets `agent:needs-attention` on the pull request as well as the issue; a later run of the task that ends cleanly clears both, as does a later successful Review. A Review that ends `checks-failed` sets it, as `failed` and `needs-human` do ([ADR 0007](../adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md#superseding-decision-2026-12-24-1411)).
- **A review that never starts.** The label must not stay on a pull request nothing will review. The coordinator keeps it for a review only when the receiver passes `--automatic-review-ledger` (`scripts/coordinator-command.ts` does so when `AUTO_REVIEW_HANDOFF=1` is set), which the operator turns on together with a receiver step in `factory_ops` that, when the planned review does not start, removes the label from the pull request and comments that the automatic review did not run. Until both exist, an Implement run removes the label itself and no label is left that nothing removes.
- **GitHub cannot be written.** Correct the labels by hand ([manual label repair](#manual-label-repair)); the warning, the Actions summary and `status` (`pullRequestSync` and `pullRequestAttentionSync`) name the pull request.

## Entry paths and the activity target

The activity target is the item the labels are written to: the repository, number and kind (issue or pull request) saved as `activityTarget` in run state. Implement, a manual task and Explore target their source issue. A Review targets the pull request it reviews, so it needs no source issue to be managed, a hand-opened pull request included; the other [visible skips](#visible-skips) still apply. A Review whose pull request target cannot be resolved (the checkout's `origin` yields no GitHub repository) skips with `missing-association` and never falls back to the source issue (`resolveActivityTarget`). A pull request number is the saved label target of a Review and of nothing else; an Implement run also writes labels to the pull request it published ([below](#the-pull-request-of-an-implement-run)), though its saved `activityTarget` stays the issue. A record saved before targets read as an issue target equal to its source association.

The source association is the one normalized `{ repo, issue }` (repository lower-cased) saved as `sourceAssociation` in run state before any label write. Only an explicit operator or author input supplies it; a task name or id, title, text, report destination, pull request number or legacy naming never does. A task run with no target executes normally with a printed and saved `missing-association` skip; a Review does not need an association, because its target is the pull request.

| Path                         | Where the association comes from                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue`                | the issue itself, in the checkout's repository                                                                                                                                                          |
| `run --task` (manual task)   | one optional `input.sourceIssue: { "repo": "owner/name", "issue": 123 }` in the task file                                                                                                               |
| `run --task ... --review-pr` | the same two inputs supply the source association; the label target is the reviewed pull request, never the association                                                                                 |
| any `run --task`             | `--source-issue <number>` (in the `--repo` checkout's repository) or `--source-issue <owner>/<name>#<number>`; when both it and `input.sourceIssue` are given they must agree. Not valid with `--issue` |

Plain `run --task` runs have no report writers, so their label transport is built only when an eligible run actually needs it, with the same credential rule as the writers (recorded as `writerIdentity`). A skipped run never looks up a credential.

### Supported resumes

`--resume-checks` compare the saved association and activity target with the supplied ones before the retained work is reopened or changed, separately from the exact execution-configuration comparison. A different repository or issue is refused (`saved with source issue o/r#7 but o/r#8 was supplied`), and so is a different activity target (`a resume never retargets saved work`) even when the report configuration matches; the run record and the retained run repository stay untouched. A [retry](#retry-archives) refuses both changes too. A resume that supplies no association inherits the saved one: it is enabled for the saved repository and issue and the label is added and removed as for any attempt (the transport is built for the saved association). A legacy record with no saved association takes a validated explicit one, or runs with a visible `missing-association` skip; nothing is inferred. Resume is not offered for PR review (a failed review is re-run) and there is no general resume mode.

## Synchronization

One shared function (`synchronizeActivity` in `coordinator/activity/synchronisation.ts`) observes the labels, applies only the required delta and verifies. It takes injected tracker and persistence, and the caller already holds the lease: there is no nested acquisition.

- The whole attempt has a 10-second budget; cancellation is forwarded through the transport's abort signal, and the attempt returns when the budget ends even if a transport ignores the signal. A label call cancelled this way fails with a safe error but does not stop the unattended session's GitHub access: later calls, including the end-of-run label removal, go ahead. A label call GitHub answered with a failure still stops the session.
- A failed verification or lost response triggers at most one retry, and only from a fresh observation: every retry reloads current local facts and current remote labels, and stops if either cannot be observed safely. An already-correct presence or absence needs no delta.
- The bounded latest diagnostic is saved as `activity.sync` (`operation`, `status`, `attempt`, `at`, short `detail`). Its statuses (`pending`, `confirmed`, `unchanged`, `failed`, `unknown`) describe the transport attempt; they are not lifecycle states.
- If the "pending" bookkeeping cannot be saved, nothing is changed. If the acknowledgement cannot be saved, the record is never left claiming `confirmed`.
- Every failure here (construction, credential or identity, read, write, verify, timeout, bookkeeping) is contained. It prints a warning but never changes the run's status, work, report, publication or exit code.

**Delayed effects cannot be fenced.** Neither cancellation nor the lease can stop a request GitHub has already accepted; a delayed add or remove can land after a newer request, and no final read proves it has settled. The guarantee is best-effort projection; stale labels are acceptable until a later fresh attempt or a [manual removal](#manual-label-repair).

## Admission and unresolved work

Before a managed run is accepted it inspects the recognized top-level records of the canonical directory (nothing else is scanned) and is refused, before anything is saved, when any record of the same repository other than its own is unresolved or ambiguous. A record belongs to the repository of its activity target (the pull request a Review or `update-branch` run targets, else the source issue), or for an Explore record its `repo`, compared in lower case. An unresolved record whose repository cannot be read blocks every repository, and so does a corrupt, unreadable, non-object or misnamed record; a resolved record never blocks:

- a saved `running` engine record, associated or a legacy one with no source association;
- an unreadable or corrupt record, an execution record whose identity does not match its file name, or an unrecognized status (legacy `publication-*` and `answer-*` side files, including `answer-lineage-*`, never block even when unreadable or corrupt; an execution-shaped record with a borrowed identity is still refused, and a saved readiness parent or answer-child execution counts like any other);
- an Explore record without trustworthy final-end evidence (a saved `terminationReason` and a `finalEndedAt` timestamp, or, for a record saved before this feature, the [legacy evidence](#legacy-explore-records) below) and without an explicit [operator abandonment](#abandonment-evidence).

A missing lock and a manually cleared stale lock are not proof that descendants or cleanup stopped, so neither resolves a record. Admission does accept a saved terminal engine outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`, including a running record that `abandon` saved as `failed`) as resolved, even though a saved outcome is not proof that its descendants stopped: otherwise every earlier run of the same repository would block all new work. An Explore record is resolved only by its final-end evidence, and an explicit operator abandonment also resolves one when its saved evidence is trustworthy (see [Abandonment evidence](#abandonment-evidence)); abandoning one record changes no other, and every other unresolved record of the same repository keeps blocking. The run's own record is left to the existing resume guards. Unmanaged runs are never inspected or blocked. The same admission applies to manual, PR-review and resumed execution; a resume's own record is left to its existing guards while other unresolved records of the same repository still block.

### Resolving a refusal, and exit codes

An unresolved record is resolved in one of two ways: a supported recovery that ends it safely (`--resume-checks`), or an explicit local `abandon` after you have inspected and stopped its work ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). `explore publish` is publication-only and never resolves one. Neither route touches a label; remove a stale label afterwards by hand ([manual label repair](#manual-label-repair)).

Exit codes, stated once. A managed run or Explore refused at admission throws before saving anything or running a phase, so it exits 1 like any thrown error (the other codes are in the [table of run ends](run-ends.md)).

| Command   | 0                         | 1                                                               | 2           |
| --------- | ------------------------- | --------------------------------------------------------------- | ----------- |
| `abandon` | the abandonment was saved | the record was refused or the save failed (prior record intact) | usage error |

An admission refusal exiting 1 is intended and permanent. Other documents point here rather than restating these codes.

This release has no automatic abandonment, saved-state editing, registry, second lock, daemon, adoption protocol or new lifecycle enum.

## `update-branch` runs

An `update-branch` run is managed, as a Review is ([saved record and labels](run-lifecycle.md#updating-a-pull-requests-branch)). It does not clear `agent:needs-attention` at admission, as a Review does. At its end the record gets `updateBranch.outcome` in place of `running` (it has no engine status), and the tracker removes `agent:in-progress` and sets `agent:needs-attention` for `needs-human`, `checks-failed` and `push-rejected`.

For `updated` and `up-to-date` it removes `agent:needs-attention` only when an earlier `update-branch` run on this pull request added it; a label a Review or a person set is kept, because the question it names may still be open. Who added it is read from the saved records of the state directory (the `activity.attentionSync` of each run on this pull request, in time order): the label is `update-branch`'s when the last record to change it is an `update-branch` run that added it, and a run that found it already there changes nothing. A record saved before this counts when it holds that change: a failed `update-branch` run that added the label saved it, so the next success removes it. With no record, a record that saved no label change, or any later Review change, there is no evidence, and the label stays. A person who removes the label and adds it again by hand leaves no record, so that one case reads as the earlier run's.

A label failure is a warning and never changes the outcome. Admission of a later run, `status` and the other readers of the state directory read the record as ended when the outcome is one of the five known ones; a record with a missing or unknown outcome is still refused. A record saved before this, with an outcome and no admission record, reads the same way.

## Explore

`node coordinator/cli.ts explore` reports activity for `agent:in-progress` under the same rules, using Explore's own saved repository and issue as its explicit `sourceAssociation`. It uses `synchronizeActivity` and the same admission, scope and skip rules; there is no second lock, registry or lifecycle state. Investigation, publication and cleanup stay separate facts, and publishing a saved report with `explore publish` never starts an investigation, adds activity or takes a new attempt (it keeps its own existing lease behavior).

1. Under the lease, scope and admission are decided before anything is saved. Context and reference loading, runner creation, the preflight and the sandbox probe follow. Only when the runner is ready for its first turn is the Explore record saved with its `sourceAssociation`, `activity` and attempt event, and only then is `agent:in-progress` added. A failure earlier ends the run failed and adds `agent:needs-attention` to the issue, since its request is consumed and nothing retries it; a later Explore clears it at its admission or clean end, as it does for other runs.
2. The investigation, report and publication run as before. A normal checkpoint, a deadline and every other early or non-null `terminationReason` are investigation facts, not cleanup evidence; none of them removes `agent:in-progress`. Once the run is accepted, a `terminationReason` other than `normal` (a deadline, an interruption or a failure without a verdict), or a report that did not publish, adds `agent:needs-attention` after cleanup, and a verdict of `needs-decision`, `resolved` or `stale` adds `needs-decision` itself once its report has published, whether or not the issue carries `needs-triage`; any other verdict adds neither. No run removes `needs-decision`: it comes off by hand.
3. The record is first saved with its `terminationReason` and without `finalEndedAt`, because the close can outlast the seconds a CI runner gives after a signal ([run-ends.md](run-ends.md#a-cancelled-run)); that save proves no cleanup, and a failure of it does not skip the close. The runner then closes, the retained run head is captured and the final outcome is saved atomically together with `finalEndedAt`. Only after that save is the label removed. If the save fails nothing is removed, the lease is released and the error propagates. The lease is held from acquisition through the final label attempt, and is released in a `finally` that also covers fallible setup (diagnostics, directories, state) before the main execution.

`finalEndedAt` is an end fact: when the coordinator saved the lifecycle's end after cleanup and head capture. It is not a new outcome and not proof of when processes actually stopped, and it does not say cleanup or publication succeeded (`cleanupError`, `repositoryError`, `terminationReason` and `publication` keep saying that). It is distinct from `endedAt`, which `abandon` writes as the operator's decision time.

Visible skips follow the same table (the fixture runner, an alternate state directory, an unverifiable scope), print on stderr and are saved; the investigation and publication proceed exactly as without activity. Explore has no `--no-writers` and this feature adds none. A label failure of any kind (construction, credential, read, write, verify, timeout, bookkeeping) prints a bounded warning and never changes the investigation outcome, exit code, report, publication, retained evidence or cleanup errors.

An unmanaged investigation of the same issue (`--state-dir` elsewhere) may overlap a managed one and outlive the canonical label's removal; the label is a statement about managed executions only. Late HTTP effects cannot be fenced: a delayed add or remove can land after a newer request, so a stale label is possible until a fresh synchronization or a [manual removal](#manual-label-repair). A crashed investigation (no `finalEndedAt`) stays unresolved: it blocks managed admission until you inspect and stop its work and explicitly retire it with `abandon`.

### Legacy Explore records

An Explore record saved before this feature has no `finalEndedAt` and no activity facts. Older code saved the record at checkpoints (an early `normal` after the investigation, `deadline` before cleanup) and again once after the runner closed and the head was captured; every other `terminationReason`, and the top-level `error` text, existed only in memory until that last save. So such a record counts as final-ended only when its own content proves that last save wrote it:

- a `terminationReason` other than `normal` and `deadline` (`interrupted`, `repository-initialization-failure`, `context-loading-failure`, `model-refused`, `execution-failure`), or
- `normal` with a top-level `error` (a failed publication).

A clean `normal` or `deadline` legacy record cannot be told apart from a crash after the early checkpoint (a later `explore publish` can even mark it published), and a record with no termination is unresolved, so none of them is accepted. An operator abandonment (`operator-abandoned`, `endedAt`) is never cleanup evidence.

**Cleaning up a legacy record.** If managed admission is refused naming an Explore record, run `status`, inspect the record and its run, stop any work it left, and `abandon` that record ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). Admission treats an abandoned Explore record with trustworthy abandonment evidence as resolved, so this cleanup unblocks managed admission at once. It stays a deliberate, audited decision per record (it never edits a record by hand); do it once per legacy record that the rule above does not accept.

## Stranded lock

These steps are separate; none of them proves a process stopped.

1. **Inspect.** The lease file (`repo-lease.<owner>+<name>.lock` for a repository, `active-task.lock` for the whole directory; `status` lists each) names the task id and pid. Check the process and its descendants (for example sandbox children) yourself.
2. **Clear safely.** Only when nothing it started is still running, remove the stale lease file by hand.
3. **Recover or retire.** A supported resume continues recoverable work under its existing guards; otherwise retire the record with the local `abandon` command ([coordinator/README.md](../../coordinator/README.md#abandoning-a-stranded-execution)), which never touches labels. Until every other record of the same repository in the canonical directory is resolved, managed admission is refused as above.
4. **Remove the label separately.** After either route, remove a stale label by hand in GitHub ([below](#manual-label-repair)).

## Manual label repair

There is no repair command ([ADR 0007](../adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md#superseding-decision-2026-12-04-660)): the label never gates execution, so the operator corrects a stale one by hand. After `node coordinator/cli.ts status` shows the execution ended (a saved terminal engine outcome, or an Explore record with `finalEndedAt`), or after you `abandon` it, remove the stale `agent:in-progress` label from its saved activity target in GitHub (the source issue, or for a Review the reviewed pull request; for an Implement run also the pull request it opened), and add or remove `agent:needs-attention` to match the outcome. The coordinator's warning and the Actions summary name the label and the target to correct. The warning names the target as `on issue o/r#N` or `on pull request o/r#N`, for example:

```text
Activity label agent:in-progress on pull request o/r#8 removal failed: <detail>; execution is unaffected; after `status` shows the execution ended (or after `abandon`), remove the stale agent:in-progress label in GitHub
```

- **One label per item.** One `agent:in-progress` label per issue or pull request means removing it for one execution also removes it for any other managed execution on the same item, so first check with `status` that no other execution of that issue or pull request is running.
- **No fencing.** A request GitHub has already accepted can still land after your edit: a delayed old add can re-add the label. Check the label again once effects settle.
- **Old records.** Records saved before this change may carry `activity-repair` events and `activity.sync` diagnostics with `source: "repair"`. Nothing reads them, and they are not migrated.

### Abandonment evidence

Crash resolution that supported recovery cannot or should not provide ends in an explicit local `abandon` ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). Abandonment itself never reads, adds or removes a label. Managed admission accepts an abandoned Explore record as resolved only when its saved evidence is trustworthy for that very execution and attempt:

- exactly one `operator-abandoned` event, saved after the latest `activity-attempt-started` event, naming this task, its kind (engine or Explore) and its recorded run, with a reason, a readable decision time and the stopped-work attestation; any evidence reference supplied must be nonempty;
- a recorded end: a terminal engine status (a running record is saved as `failed` by `abandon`), or an Explore `terminationReason` with an end time (`endedAt`, the operator's decision time; never rewritten into `finalEndedAt`);
- a failed abandonment save is never authority, because only a saved event counts.

Missing, corrupt or ambiguous evidence is a refusal, never an inference. Abandonment does not prove processes or cleanup stopped, and label absence afterwards is not proof that no work remains. An abandoned execution is never resumed (both resume paths and `classifyRecovery` refuse it), and a reapplied `agent:implement` retries it as a new run of the same task, judged by its saved outcome ([Retry](run-lifecycle.md#retry)). A retained Explore report can still be published with `explore publish`, which stays publication-only and preserves the abandonment and its audit facts.

Old readiness side files are inert and are neither migrated nor deleted. Saved readiness parents remain readable, but cannot be resumed or continued.

### Retry archives

A retry replaces the task's live saved record after preserving the ended record
under `archive/<task id>/<run id>.json`. The archived record and its run
repository remain evidence; `archive/` is not scanned for managed admission or
as an unresolved live task. Before anything is archived, a retry refuses a
changed source issue and, like a resume, a changed activity target
(`assertSavedActivityTarget` in `coordinator/retry-archive.ts`). Refused
retries leave the live record and archive untouched. Retry run storage uses a sibling runtime directory keyed by the new
run id, so its writable runtime mount does not contain the old run repository.
