# Issue activity label

For a stranded execution, inspect and stop the work, copy the `status` suggestion, replace its reason placeholder and run it. An evidence reference is optional; see the [operator procedure](../../coordinator/README.md#abandoning-a-stranded-execution).

A direct `run --issue` execution, a manual task, an explicitly associated PR review, a supported engine resume and an `explore` investigation each add the coordinator-owned `agent:in-progress` label to their explicit source issue once the agent can start real work (the execution is accepted after all pre-work and just before its first model turn), and remove it during finalization from saved end facts (a saved terminal outcome, or an Explore record's final-end evidence). This page is the reference for what that label does and does not mean; [ADR 0007](../adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md) records why it is canonical-only, why admission refuses unresolved records and why abandonment is local. Terms are in [GLOSSARY.md](../../GLOSSARY.md); the lease is in [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).

## What the label means

- It describes managed executions in this account's canonical state directory only. It is not global factory status.
- **Canonical-only.** "Managed" means the run's state directory is the canonical one (the default, `~/.local/share/software-factory/coordinator/`) by physical identity. An absolute path, relative path, parent traversal (`..`) or ancestor symlink that reaches the same directory is the same directory and shares its lease. A genuinely different `--state-dir` is unmanaged.
- **Presence may be stale.** A crash, an unreachable GitHub or a lost response leaves the label in place until a later fresh attempt or repair.
- **Absence proves nothing.** It does not show that no work exists, that the process or its descendants stopped, or that another host or unmanaged run is idle.
- **Unmanaged overlap is allowed.** An unmanaged run for the same issue may execute at the same time and keep running after the canonical label is removed. The label never restricts execution.
- **Coordinator-owned labels.** The factory owns `agent:in-progress` and
  `agent:needs-attention`. On a safely ended implementation attempt
  that needs operator action, it removes `agent:in-progress` and sets
  `agent:needs-attention` under the same lease. Accepting an implementation or
  publication recovery clears attention. It adds and removes labels by name,
  preserves unrelated labels, and expects both labels to be provisioned once
  on the repository. A missing label produces a best-effort warning and does
  not stop unattended GitHub access. Create the labels once in the repository:

  ```sh
  gh label create agent:in-progress --repo owner/name
  gh label create agent:needs-attention --repo owner/name
  ```

  If another writer failure stops access, run the task-specific
  `repair-activity` command manually to reconcile the latest attempt.

## Direct invocation

```sh
node coordinator/cli.ts run --issue 123 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

The normalized source repository and issue (`sourceAssociation` in run state) come only from `--issue`; task names, titles, text, report destinations and pull request numbers never supply it. It is saved independently of where reports go, so a different report destination does not change which issue is labeled.

Writers follow the established rule ([docs/coordinator/writer-identity.md](writer-identity.md)): `FACTORY_WRITER_TOKEN` when supplied, otherwise the operator's `gh` login. The writer mode and resolvable login are recorded in run state and the ended-run report. The label is changed host-side; the credential never enters a model environment, a shell expansion or a saved diagnostic.

The GitHub operations are: list the issue's labels (all pages), check that the repository label exists, add the named label (`POST .../issues/{n}/labels` with `{"labels":["agent:in-progress"]}`, which appends) and remove the named label (`DELETE .../issues/{n}/labels/agent%3Ain-progress`). The token needs Issues (or Pull requests) write access to the repository. A 404 on the repository-label existence read is reported with its `gh label create` command and does not close unattended GitHub access. A 404 on add includes setup guidance; a 404 on remove may mean the label is absent from the issue. Other GitHub failures keep their existing behavior.

## Visible skips

A run that does not report activity says so on stderr, saves `activity.policy: "skipped"` with a `skipReason`, and shows it in the JSON summary. Execution, resume and publication proceed exactly as without the feature, and no label credential is looked up for the skip.

| `skipReason`                | When                                                                 |
| --------------------------- | -------------------------------------------------------------------- |
| `alternate-state-directory` | `--state-dir` names a directory other than the canonical one         |
| `scope-unverifiable`        | the directories' identity could not be inspected; nothing is guessed |
| `no-writers`                | `--no-writers`: no GitHub writes, scope and publication unchanged    |
| `fixture`                   | the fixture runner                                                   |
| `missing-association`       | no explicit source issue was supplied (see the entry paths below)    |

An absent canonical directory is not created just to skip an alternate run.

## Lifecycle

1. Under the lease, scope and admission are decided (below).
2. Pre-work runs first: run repository initialization (including the hooks reproducibility check), issue and discussion loading, reference loading, runner creation, workspace setup, the API-key preflight and the sandbox probe. A run that fails here is never accepted: it saves its ordinary failed outcome and report, adds and removes no label and records no activity facts. A missing generated hooks directory fails here with the fix, `npm run setup` in the source checkout; hooks are never regenerated.
3. The runner then announces it is ready for its first turn (where `boundary.modelInvoked` is set), and the run is accepted and saved with its `sourceAssociation`, `activity.policy` and a fresh `activity.attempt`. A runner with no pre-work of its own (the fixture runner) is accepted just before it runs. A crash after pre-work and before acceptance leaves a `running` record with no activity facts and no label ever added; admission still treats that record as unresolved, so ADR 0007 is unchanged.
4. Only then is the label added, within a fixed 10-second budget.
5. At every saved terminal outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`) the existing terminal save and report happen first. The runner then closes, and the label is removed from the saved outcome, all still under the lease; the lease is released in a `finally`.
6. If the terminal outcome could not be saved, nothing is removed: the saved record still says `running`.

An accepted engine resume (`--resume-checks`) is a fresh attempt: its correlation is new, `activity.sync` starts empty, and the earlier attempt's activity (with its end and removal evidence) moves to `activityHistory` and the events. An old terminal or confirmed-removal checkpoint therefore never counts for the resumed attempt.

## Entry paths and explicit source association

The source association is the one normalized `{ repo, issue }` (repository lower-cased) saved as `sourceAssociation` in run state before any label write. Only an explicit operator or author input supplies it; a task name or id, title, text, report destination, pull request number or legacy naming never does, and an unassociated run executes normally with a printed and saved `missing-association` skip.

| Path                         | Where the association comes from                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue`                | the issue itself, in the checkout's repository                                                                                                                                                          |
| `run --task` (manual task)   | one optional `input.sourceIssue: { "repo": "owner/name", "issue": 123 }` in the task file                                                                                                               |
| `run --task ... --review-pr` | the same two inputs; the PR number is never the association                                                                                                                                             |
| any `run --task`             | `--source-issue <number>` (in the `--repo` checkout's repository) or `--source-issue <owner>/<name>#<number>`; when both it and `input.sourceIssue` are given they must agree. Not valid with `--issue` |

Plain `run --task` runs have no report writers, so their label transport is built only when an eligible run actually needs it, with the same credential rule as the writers (`FACTORY_WRITER_TOKEN`, otherwise the operator's `gh` login, recorded as `writerIdentity`). A skipped run never looks up a credential.

### Supported resumes

`--resume-checks` compare the saved association with the supplied one before the retained work is reopened or changed, separately from the exact execution-configuration comparison. A different repository or issue is refused (`saved with source issue o/r#7 but o/r#8 was supplied`) even when the report configuration matches; the run record and the retained run repository stay untouched. A resume that supplies no association inherits the saved one: it is enabled for the saved repository and issue and the label is added and removed as for any attempt (the transport is built for the saved association). A legacy record with no saved association takes a validated explicit one, or runs with a visible `missing-association` skip; nothing is inferred. Resume is not offered for PR review (a failed review is re-run) and there is no general resume mode.

## Synchronization

One shared function (`synchronizeActivity` in `coordinator/activity/synchronisation.ts`) observes the labels, applies only the required delta and verifies. It takes injected tracker and persistence, and the caller already holds the lease: there is no nested acquisition.

- The whole attempt has a 10-second budget; cancellation is forwarded through the transport's abort signal, and the attempt returns when the budget ends even if a transport ignores the signal.
- A failed verification or lost response triggers at most one retry, and only from a fresh observation: every retry reloads current local facts and current remote labels, and stops if either cannot be observed safely. An already-correct presence or absence needs no delta.
- The bounded latest diagnostic is saved as `activity.sync` (`operation`, `status`, `attempt`, `at`, short `detail`). Its statuses (`pending`, `confirmed`, `unchanged`, `failed`, `unknown`) describe the transport attempt; they are not lifecycle states.
- If the "pending" bookkeeping cannot be saved, nothing is changed. If the acknowledgement cannot be saved, the record is never left claiming `confirmed`.
- Every failure here (construction, credential or identity, read, write, verify, timeout, bookkeeping) is contained. It prints a warning but never changes the run's status, work, report, publication or exit code.

**Delayed effects cannot be fenced.** Neither cancellation nor the lease can stop a request GitHub has already accepted; a delayed add or remove can land after a newer request, and no final read proves it has settled. The guarantee is best-effort projection; stale labels are acceptable until a later fresh attempt or an explicit [repair](#repair).

## Admission and unresolved work

Before a managed run is accepted it inspects the recognized top-level records of the canonical directory (nothing else is scanned) and is refused, before anything is saved, when any record other than its own is unresolved or ambiguous:

- a saved `running` engine record, associated or a legacy one with no source association;
- an unreadable or corrupt record, an execution record whose identity does not match its file name, or an unrecognized status (legacy `publication-*` and `answer-*` side files, including `answer-lineage-*`, never block even when unreadable or corrupt; an execution-shaped record with a borrowed identity is still refused, and a saved readiness parent or answer-child execution counts like any other);
- an Explore record without trustworthy final-end evidence (a saved `terminationReason` and a `finalEndedAt` timestamp, or, for a record saved before this feature, the [legacy evidence](#legacy-explore-records) below) and without an explicit [operator abandonment](#repair-after-abandonment).

A missing lock and a manually cleared stale lock are not proof that descendants or cleanup stopped, so neither resolves a record. Admission does accept a saved terminal engine outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`, including a running record that `abandon` saved as `failed`) as resolved, even though a saved outcome is not proof that its descendants stopped: otherwise every earlier run in the directory would block all new work. Only repair demands more (recorded process end, or an acknowledgement) before it changes a label. An Explore record is resolved only by its final-end evidence, and an explicit operator abandonment also resolves one when its saved evidence is trustworthy (see [Repair after abandonment](#repair-after-abandonment)); abandoning one record changes no other, and every other unresolved record keeps blocking. The run's own record is left to the existing resume guards. Unmanaged runs are never inspected or blocked. The same admission applies to manual, PR-review and resumed execution; a resume's own record is left to its existing guards while other unresolved records still block.

### Resolving a refusal, and exit codes

An unresolved record is resolved in one of two ways: a supported recovery that ends it safely (`--resume-checks`), or an explicit local `abandon` after you have inspected and stopped its work ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). `explore publish` is publication-only and never resolves one. Neither route touches a label; a stale label is removed afterwards by a separate [`repair-activity`](#repair).

Exit codes, stated once. A managed run or Explore refused at admission throws before saving anything or running a phase, so it exits 1 like any thrown error (the other codes keep the [table in the coordinator README](../../coordinator/README.md#exit-codes)).

| Command           | 0                                | 1                                                               | 2           |
| ----------------- | -------------------------------- | --------------------------------------------------------------- | ----------- |
| `repair-activity` | label `confirmed` or `unchanged` | a refusal, or the transport `failed` or `unknown`               | usage error |
| `abandon`         | the abandonment was saved        | the record was refused or the save failed (prior record intact) | usage error |

An admission refusal exiting 1 is intended and permanent. Other documents point here rather than restating these codes.

This release has no automatic abandonment, saved-state editing, registry, second lock, daemon, adoption protocol or new lifecycle enum.

## Explore

`node coordinator/cli.ts explore` reports activity for the same label, under the same rules, using Explore's own saved repository and issue as its explicit `sourceAssociation`. It uses `synchronizeActivity` and the same admission, scope and skip rules; there is no second lock, registry or lifecycle state. Investigation, publication and cleanup stay separate facts, and publishing a saved report with `explore publish` never starts an investigation, adds activity or takes a new attempt (it keeps its own existing lease behavior).

1. Under the lease, scope and admission are decided before anything is saved. Context and reference loading, runner creation, the preflight and the sandbox probe follow. Only when the runner is ready for its first turn is the Explore record saved with its `sourceAssociation`, `activity` and attempt event, and only then is the label added; a failure earlier ends the run failed with no label change.
2. The investigation, report and publication run as before. A normal checkpoint, a deadline and every other early or non-null `terminationReason` are investigation facts, not cleanup evidence; none of them removes the label.
3. The runner then closes, the retained run head is captured and the final outcome is saved atomically together with `finalEndedAt`. Only after that save is the label removed. If the save fails nothing is removed, the lease is released and the error propagates. The lease is held from acquisition through the final label attempt, and is released in a `finally` that also covers fallible setup (diagnostics, directories, state) before the main execution.

`finalEndedAt` is an end fact: when the coordinator saved the lifecycle's end after cleanup and head capture. It is not a new outcome and not proof of when processes actually stopped, and it does not say cleanup or publication succeeded (`cleanupError`, `repositoryError`, `terminationReason` and `publication` keep saying that). It is distinct from `endedAt`, which `abandon` writes as the operator's decision time.

Visible skips follow the same table (the fixture runner, an alternate state directory, an unverifiable scope), print on stderr and are saved; the investigation and publication proceed exactly as without activity. Explore has no `--no-writers` and this feature adds none. A label failure of any kind (construction, credential, read, write, verify, timeout, bookkeeping) prints a bounded warning and never changes the investigation outcome, exit code, report, publication, retained evidence or cleanup errors.

An unmanaged investigation of the same issue (`--state-dir` elsewhere) may overlap a managed one and outlive the canonical label's removal; the label is a statement about managed executions only. Late HTTP effects cannot be fenced: a delayed add or remove can land after a newer request, so a stale label is possible until a fresh synchronization or an explicit [repair](#repair) (`repair-activity --task-id explore-<uuid>`). A crashed investigation (no `finalEndedAt`) stays unresolved: it blocks managed admission and is refused by repair until you inspect and stop its work and explicitly retire it with `abandon`.

Checks for this behavior: in a fresh checkout run `npm run setup` once (it installs the Git hooks), then `npm test` and `npm run format:check`. The Explore activity tests are the `explore-activity-*.test.ts` files (lifecycle), `explore-repair.test.mjs` and `explore-activity-processes.test.mjs` (two real processes with file barriers); none uses a model, GitHub or the real home directory. Never bypass hooks (`--no-verify`).

### Legacy Explore records

An Explore record saved before this feature has no `finalEndedAt` and no activity facts. Older code saved the record at checkpoints (an early `normal` after the investigation, `deadline` before cleanup) and again once after the runner closed and the head was captured; every other `terminationReason`, and the top-level `error` text, existed only in memory until that last save. So such a record counts as final-ended only when its own content proves that last save wrote it:

- a `terminationReason` other than `normal` and `deadline` (`interrupted`, `execution-failure`, `context-loading-failure`, `repository-initialization-failure`), or
- `normal` with a top-level `error` (a failed publication).

A clean `normal` or `deadline` legacy record cannot be told apart from a crash after the early checkpoint (a later `explore publish` can even mark it published), and a record with no termination is unresolved, so none of them is accepted. An operator abandonment (`operator-abandoned`, `endedAt`) is never cleanup evidence. A legacy record carries no source association, so repair does not apply to it either.

**One-time cleanup after this change merges.** If managed admission is refused naming an Explore record, run `status`, inspect the record and its run, stop any work it left, and `abandon` that record ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). Admission treats an abandoned Explore record with trustworthy abandonment evidence as resolved, so this cleanup unblocks managed admission at once. It stays a deliberate, audited decision per record (it never edits a record by hand); do it once per legacy record that the rule above does not accept. A legacy record carries no source association, so abandoning it never authorizes a label repair.

## Stranded lock

These steps are separate; none of them proves a process stopped.

1. **Inspect.** `active-task.lock` names the task id and pid. Check the process and its descendants (for example sandbox children) yourself.
2. **Clear safely.** Only when nothing it started is still running, remove the stale lock by hand.
3. **Recover or retire.** A supported resume continues recoverable work under its existing guards; otherwise retire the record with the local `abandon` command ([coordinator/README.md](../../coordinator/README.md#abandoning-a-stranded-execution)), which never touches labels. Until every other record in the canonical directory is resolved, managed admission is refused as above.
4. **Repair separately.** After either route, a stale label is removed only by a fresh, explicit `repair-activity` request ([below](#repair-after-abandonment)).

## Repair

`node coordinator/cli.ts repair-activity --task-id <id>` is the explicit way to remove a stale label from safely ended or explicitly abandoned engine or Explore work (how-to: [coordinator/README.md](../../coordinator/README.md#repairing-a-stale-activity-label)). It is canonical-only, shares the existing lease (taken once, never cleared or taken over) and the same `synchronizeActivity` observe/delta/verify function, and decides only from current local records and current remote labels.

- **Eligible:** a saved terminal engine outcome, or an Explore record with current final-end evidence (`finalEndedAt`) or trustworthy [operator-abandonment evidence](#repair-after-abandonment), with a valid normalized source association, `activity.policy: "enabled"`, a current attempt that correlates with the saved `activity-attempt-started` event and diagnostic, and no unresolved other record in the directory. An engine outcome also needs recorded evidence that the process ended, or the operator's attested abandonment; without either an operator acknowledgement is required and saved. Explore's `finalEndedAt` is saved only after cleanup, so it needs no acknowledgement.
- **Refused:** running or unrecognized records, Explore records with neither final-end evidence nor trustworthy abandonment evidence, legacy Explore records (they carry no source association), records whose abandonment evidence is present but corrupt, ambiguous or about another execution, unassociated legacy records, skipped activity, corrupt or ambiguous identity, an alternate or unverifiable state directory, and a record that changed during the repair.
- **Old A cannot clear newer B.** While B holds the lease repair fails promptly. After B crashes and its lease is cleared by hand, B's saved `running` record still blocks the removal until a supported recovery or an explicit abandonment ends it. A later attempt of the same task replaces the earlier one: only the current attempt counts, and earlier attempts stay in `activityHistory`.
- **Bounded bookkeeping only.** The latest `activity.sync` (`source: "repair"`) and one `activity-repair` event per finished attempt. If the "pending" checkpoint cannot be saved nothing is changed; if the confirmation cannot be saved the status is `unknown` and the record is not left claiming `confirmed`. Lifecycle facts, outcomes, reports and retained work are never changed.
- **No fencing.** Repair neither stops nor waits for requests already accepted by GitHub, so it cannot promise exactly-once effects, bounded staleness or that a final read proves settlement. A delayed old request can re-add the label after a repair; run it again after effects settle.

- **Writer identity.** The label transport uses the run's credential rule (`FACTORY_WRITER_TOKEN`, otherwise the operator's `gh` login). Repair does **not** require the current credential mode or login to match the identity saved with the execution, since a token may have changed since; the identity repair actually ran under is recorded as `writerIdentity` in the repair's `activity.sync` diagnostic and `activity-repair` event, and the execution's saved `writerIdentity` is never rewritten. (Publishing a saved Explore report keeps its own, separate identity rule.)

Repair neither abandons, resumes, clears leases, terminates descendants nor publishes. Supported recovery (`--resume-checks`) may be used first under its existing guards, and after it ends safely repair needs no abandonment. Saved state is never edited by hand as part of this procedure.

### Repair after abandonment

Crash resolution that supported recovery cannot or should not provide ends in an explicit local `abandon` ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)); repair of the stale label is then a **separate, later** request. The order is: crash after accepted persistence leaves a running record, the label and a stranded lease; repair and other managed work refuse it; you inspect and stop the work; you clear the stale lease by hand only when quiescent; the unresolved record keeps refusing both repair and unrelated managed admission; you `abandon` it; then you request `repair-activity`. Abandonment itself never reads, adds or removes a label.

Repair accepts an abandoned record only when its saved evidence is trustworthy for that very execution and attempt, validated afresh under the lease and again before every retry:

- exactly one `operator-abandoned` event, saved after the latest `activity-attempt-started` event, naming this task, its kind (engine or Explore) and its recorded run, with a reason, a readable decision time and the stopped-work attestation; any evidence reference supplied must be nonempty;
- a recorded end: a terminal engine status (a running record is saved as `failed` by `abandon`), or an Explore `terminationReason` with an end time (`endedAt`, the operator's decision time; never rewritten into `finalEndedAt`);
- the usual source association, enabled policy and attempt correlation; a failed abandonment save is never authority because only a saved event counts.

Missing, corrupt or ambiguous evidence, a legacy record without a trustworthy source association, or another unresolved record in the directory is a refusal, never an inference. The operator's attestation stands in for the process-end record an engine's repair otherwise needs, so no `--acknowledge-uncertainty` is required; the repair event records `basis: "operator-abandonment"`. It does not prove processes or cleanup stopped, and label absence afterwards is not proof that no work remains. Old abandoned A cannot remove activity for newer B: while B holds the lease repair fails promptly; after B crashes and its lease is cleared by hand, B's saved running record still blocks A's repair until B is supportedly recovered or abandoned in its own right. An abandoned execution is never resumed (both resume paths and `classifyRecovery` refuse it), and direct new work takes a new task id. A retained Explore report can still be published with `explore publish`, which stays publication-only and preserves the abandonment and its audit facts.

Lost acknowledgements, failed fresh loads and failed prerequisite saves stay bounded and explicit (`failed`/`unknown`). A delayed old add or remove can still land after a newer attempt or a repair; accept temporary drift and run `repair-activity` again after effects settle. No cancellation, lease, final read or fixed delay fences HTTP effects, and one `agent:in-progress` label per issue means a removal for one execution is also a removal for any other managed execution on the same issue, which is why every other unresolved record must be resolved first.

Old readiness side files are inert and are neither migrated nor deleted. Saved readiness parents remain readable, but cannot be resumed or continued.

### Retry archives

A retry replaces the task's live saved record after preserving the ended record
under `archive/<task id>/<run id>.json`. The archived record and its run
repository remain evidence; `archive/` is not scanned for managed admission or
as an unresolved live task. Refused retries leave the live record and archive
untouched. Retry run storage uses a sibling runtime directory keyed by the new
run id, so its writable runtime mount does not contain the old run repository.
