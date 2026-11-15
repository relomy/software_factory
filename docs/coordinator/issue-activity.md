# Issue activity label

A direct `run --issue` execution, a manual task, an explicitly associated PR review, a readiness child, a supported engine resume and an `explore` investigation each add the coordinator-owned `agent:in-progress` label to their explicit source issue once the execution is durably accepted, and remove it during finalization from saved end facts (a saved terminal outcome, or an Explore record's final-end evidence). This page is the reference for what that label does and does not mean. Terms are in [GLOSSARY.md](../../GLOSSARY.md); the lease is in [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).

## What the label means

- It describes managed executions in this account's canonical state directory only. It is not global factory status.
- **Canonical-only.** "Managed" means the run's state directory is the canonical one (the default, `~/.local/share/software-factory/coordinator/`) by physical identity. An absolute path, relative path, parent traversal (`..`) or ancestor symlink that reaches the same directory is the same directory and shares its lease. A genuinely different `--state-dir` is unmanaged.
- **Presence may be stale.** A crash, an unreachable GitHub or a lost response leaves the label in place until a later fresh attempt or repair.
- **Absence proves nothing.** It does not show that no work exists, that the process or its descendants stopped, or that another host or unmanaged run is idle.
- **Unmanaged overlap is allowed.** An unmanaged run for the same issue may execute at the same time and keep running after the canonical label is removed. The label never restricts execution.
- **One label, exclusive.** The factory owns `agent:in-progress` exclusively. Already-present labels are observed state, not a conflict, and need no adoption step. The factory touches no other label: it adds and removes this one by name, preserves unrelated and concurrently added labels, never replaces the set, and never creates the repository label (create it once yourself; a missing label is reported and skipped).

## Direct invocation

```sh
node coordinator/cli.mjs run --issue 123 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

The normalized source repository and issue (`sourceAssociation` in run state) come only from `--issue`; task names, titles, text, report destinations and pull request numbers never supply it. It is saved independently of where reports go, so a different report destination does not change which issue is labeled.

Writers follow the established rule ([docs/agents/issue-tracker.md](../agents/issue-tracker.md#writer-identity)): `FACTORY_WRITER_TOKEN` when supplied, otherwise the operator's `gh` login. The writer mode and resolvable login are recorded in run state and the ended-run report. The label is changed host-side; the credential never enters a model environment, a shell expansion or a saved diagnostic.

The GitHub operations are: list the issue's labels (all pages), check that the repository label exists, add the named label (`POST .../issues/{n}/labels` with `{"labels":["agent:in-progress"]}`, which appends) and remove it (`DELETE .../issues/{n}/labels/agent%3Ain-progress`). The token needs Issues (or Pull requests) write access to the repository. GitHub's reference does not say what a missing label does on add, so the coordinator checks first rather than relying on it.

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
2. The run is accepted and saved with its `sourceAssociation`, `activity.policy` and a fresh `activity.attempt`.
3. Only then is the label added, within a fixed 10-second budget.
4. At every saved terminal outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`) the existing terminal save and report happen first. The runner then closes, and the label is removed from the saved outcome, all still under the lease; the lease is released in a `finally`.
5. If the terminal outcome could not be saved, nothing is removed: the saved record still says `running`.

An accepted engine resume (`--resume-checks`, `--retry-setup`) is a fresh attempt: its correlation is new, `activity.sync` starts empty, and the earlier attempt's activity (with its end and removal evidence) moves to `activityHistory` and the events. An old terminal or confirmed-removal checkpoint therefore never counts for the resumed attempt.

## Entry paths and explicit source association

The source association is the one normalized `{ repo, issue }` (repository lower-cased) saved as `sourceAssociation` in run state before any label write. Only an explicit operator or author input supplies it; a task name or id, title, text, report destination, pull request number or legacy naming never does, and an unassociated run executes normally with a printed and saved `missing-association` skip.

| Path                              | Where the association comes from                                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue`                     | the issue itself, in the checkout's repository                                                                                                                                                          |
| `run --task` (manual task)        | one optional `input.sourceIssue: { "repo": "owner/name", "issue": 123 }` in the task file                                                                                                               |
| `run --task ... --review-pr`      | the same two inputs; the PR number is never the association                                                                                                                                             |
| any `run --task`                  | `--source-issue <number>` (in the `--repo` checkout's repository) or `--source-issue <owner>/<name>#<number>`; when both it and `input.sourceIssue` are given they must agree. Not valid with `--issue` |
| `readiness`, `readiness continue` | the readiness `--issue` itself, in the `--repo` checkout's repository (direct issue execution input); an explicit `--source-issue` may only restate it, and a different one is refused                  |

The readiness answer-continuation task keeps its own `input.sourceIssue` content pin (`repository`, `issueNumber`, title, body); that shape is not an association and is never read as one. Report and publication configuration stays independent of the association, and it is not part of the run's identity: execution-configuration comparison, task content identity and the task, coordinator, head and source-Git guards are unchanged.

Plain `run --task` runs have no report writers, so their label transport is built only when an eligible run actually needs it, with the same credential rule as the writers (`FACTORY_WRITER_TOKEN`, otherwise the operator's `gh` login, recorded as `writerIdentity`). A skipped run never looks up a credential.

### Readiness

`readiness` preparation and dispatch never touch a label and never create an activity attempt; they hold no lock and write no run record. The readiness `--issue` is the association, exactly as for `run --issue`; they carry it to the child as `--source-issue`. An explicit `--source-issue` that differs from `--issue` is refused before anything is prepared, never silently preferred. Only the readiness-only child that actually accepts execution adds the label. The child acquires the existing lease and revalidates canonical admission when it accepts, so a different execution left unresolved in the preparation/dispatch gap refuses it before anything is saved. `readiness continue` refuses a changed association before pinning the answer or creating the child, and carries the parent's saved association (or `--issue` for a legacy parent with none) to the accepted child; `--issue` differing from a saved association is refused like any other changed association. `readiness publish` takes no `--source-issue` and, like `status` and `explore publish`, never creates an attempt; it keeps its own lease behavior.

### Supported resumes

`--resume-checks` and `--retry-setup` compare the saved association with the supplied one before the retained work is reopened or changed, separately from the exact execution-configuration comparison. A different repository or issue is refused (`saved with source issue o/r#7 but o/r#8 was supplied`) even when the report configuration matches; the run record and the retained run repository stay untouched. A resume that supplies no association inherits the saved one: it is enabled for the saved repository and issue and the label is added and removed as for any attempt (the transport is built for the saved association). A legacy record with no saved association takes a validated explicit one, or runs with a visible `missing-association` skip; nothing is inferred. (Readiness always supplies its `--issue`, so a readiness resume is compared with the saved association rather than inheriting it.) Resume is not offered for PR review (a failed review is re-run) and there is no general resume mode.

## Synchronization

One shared function (`synchronizeActivity` in `coordinator/activity.mjs`) observes the labels, applies only the required delta and verifies. It takes injected tracker and persistence, and the caller already holds the lease: there is no nested acquisition.

- The whole attempt has a 10-second budget; cancellation is forwarded through the transport's abort signal, and the attempt returns when the budget ends even if a transport ignores the signal.
- A failed verification or lost response triggers at most one retry, and only from a fresh observation: every retry reloads current local facts and current remote labels, and stops if either cannot be observed safely. An already-correct presence or absence needs no delta.
- The bounded latest diagnostic is saved as `activity.sync` (`operation`, `status`, `attempt`, `at`, short `detail`). Its statuses (`pending`, `confirmed`, `unchanged`, `failed`, `unknown`) describe the transport attempt; they are not lifecycle states.
- If the "pending" bookkeeping cannot be saved, nothing is changed. If the acknowledgement cannot be saved, the record is never left claiming `confirmed`.
- Every failure here (construction, credential or identity, read, write, verify, timeout, bookkeeping) is contained. It prints a warning but never changes the run's status, work, report, publication or exit code.

**Delayed effects cannot be fenced.** Neither cancellation nor the lease can stop a request GitHub has already accepted; a delayed add or remove can land after a newer request, and no final read proves it has settled. The guarantee is best-effort projection; stale labels are acceptable until a later fresh attempt or an explicit [repair](#repair).

## Admission and unresolved work

Before a managed run is accepted it inspects the recognized top-level records of the canonical directory (nothing else is scanned) and is refused, before anything is saved, when any record other than its own is unresolved or ambiguous:

- a saved `running` engine record, associated or a legacy one with no source association;
- an unreadable or corrupt record, a record whose identity does not match its file name, or an unrecognized status;
- an Explore record without trustworthy final-end evidence: a saved `terminationReason` and a `finalEndedAt` timestamp, or, for a record saved before this feature, the [legacy evidence](#legacy-explore-records) below.

A missing lock, a saved terminal outcome and a manually cleared stale lock are not proof that descendants or cleanup stopped, so none of them resolves a record. The run's own record is left to the existing resume guards. Unmanaged runs are never inspected or blocked. The same admission applies to manual, PR-review, readiness-child and resumed execution; a resume's own record is left to its existing guards while other unresolved records still block.

This release has no automatic abandonment, saved-state editing, registry, second lock, daemon, adoption protocol or new lifecycle enum.

## Explore

`node coordinator/cli.mjs explore` reports activity for the same label, under the same rules, using Explore's own saved repository and issue as its explicit `sourceAssociation`. It uses `synchronizeActivity` and the same admission, scope and skip rules; there is no second lock, registry or lifecycle state. Investigation, publication and cleanup stay separate facts, and publishing a saved report with `explore publish` never starts an investigation, adds activity or takes a new attempt (it keeps its own existing lease behavior).

1. Under the lease, scope and admission are decided before anything is saved. The Explore record is then saved with its `sourceAssociation`, `activity` and attempt event, and only then is the label added.
2. The investigation, report and publication run as before. A normal checkpoint, a deadline and every other early or non-null `terminationReason` are investigation facts, not cleanup evidence; none of them removes the label.
3. The runner then closes, the retained run head is captured and the final outcome is saved atomically together with `finalEndedAt`. Only after that save is the label removed. If the save fails nothing is removed, the lease is released and the error propagates. The lease is held from acquisition through the final label attempt, and is released in a `finally` that also covers fallible setup (diagnostics, directories, state) before the main execution.

`finalEndedAt` is an end fact: when the coordinator saved the lifecycle's end after cleanup and head capture. It is not a new outcome and not proof of when processes actually stopped, and it does not say cleanup or publication succeeded (`cleanupError`, `repositoryError`, `terminationReason` and `publication` keep saying that). It is distinct from `endedAt`, which `abandon` writes as the operator's decision time.

Visible skips follow the same table (the fixture runner, an alternate state directory, an unverifiable scope), print on stderr and are saved; the investigation and publication proceed exactly as without activity. Explore has no `--no-writers` and this feature adds none. A label failure of any kind (construction, credential, read, write, verify, timeout, bookkeeping) prints a bounded warning and never changes the investigation outcome, exit code, report, publication, retained evidence or cleanup errors.

An unmanaged investigation of the same issue (`--state-dir` elsewhere) may overlap a managed one and outlive the canonical label's removal; the label is a statement about managed executions only. Late HTTP effects cannot be fenced: a delayed add or remove can land after a newer request, so a stale label is possible until a fresh synchronization or an explicit [repair](#repair) (`repair-activity --task-id explore-<uuid>`). A crashed investigation (no `finalEndedAt`) stays unresolved: it blocks managed admission and is refused by repair until you inspect and stop its work and explicitly retire it with `abandon`.

Checks for this behavior: in a fresh checkout run `npm run setup` once (it installs the Git hooks), then `npm test` and `npm run format:check`. The Explore activity tests are `explore-activity.test.mjs` (lifecycle), `explore-repair.test.mjs` and `explore-activity-processes.test.mjs` (two real processes with file barriers); none uses a model, GitHub or the real home directory. Never bypass hooks (`--no-verify`).

### Legacy Explore records

An Explore record saved before this feature has no `finalEndedAt` and no activity facts. Older code saved the record at checkpoints (an early `normal` after the investigation, `deadline` before cleanup) and again once after the runner closed and the head was captured; every other `terminationReason`, and the top-level `error` text, existed only in memory until that last save. So such a record counts as final-ended only when its own content proves that last save wrote it:

- a `terminationReason` other than `normal` and `deadline` (`interrupted`, `execution-failure`, `context-loading-failure`, `repository-initialization-failure`), or
- `normal` with a top-level `error` (a failed publication).

A clean `normal` or `deadline` legacy record cannot be told apart from a crash after the early checkpoint (a later `explore publish` can even mark it published), and a record with no termination is unresolved, so none of them is accepted. An operator abandonment (`operator-abandoned`, `endedAt`) is never cleanup evidence. A legacy record carries no source association, so repair does not apply to it either.

**One-time cleanup after this change merges.** If managed admission is refused naming an Explore record, run `status`, inspect the record and its run, stop any work it left, and `abandon` that record ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). Admission treats an abandoned Explore record as resolved once abandonment-aware admission is available (spec #153, ticket #159); until then it stays refused. Do this once per legacy record that the rule above does not accept.

## Stranded lock

These steps are separate; none of them proves a process stopped.

1. **Inspect.** `active-task.lock` names the task id and pid. Check the process and its descendants (for example sandbox children) yourself.
2. **Clear safely.** Only when nothing it started is still running, remove the stale lock by hand.
3. **Recover or retire.** A supported resume continues recoverable work under its existing guards; otherwise retire the record with the local `abandon` command ([coordinator/README.md](../../coordinator/README.md#abandoning-a-stranded-execution)), which never touches labels. Until every other record in the canonical directory is resolved, managed admission is refused as above.

## Repair

`node coordinator/cli.mjs repair-activity --task-id <id>` is the explicit way to remove a stale label from safely ended engine work (how-to: [coordinator/README.md](../../coordinator/README.md#repairing-a-stale-activity-label)). It is canonical-only, shares the existing lease (taken once, never cleared or taken over) and the same `synchronizeActivity` observe/delta/verify function, and decides only from current local records and current remote labels.

- **Eligible:** a saved terminal engine outcome, or an Explore record with current final-end evidence (`finalEndedAt`), with a valid normalized source association, `activity.policy: "enabled"`, a current attempt that correlates with the saved `activity-attempt-started` event and diagnostic, and no unresolved other record in the directory. An engine outcome also needs recorded evidence that the process ended; without it an operator acknowledgement is required and saved. Explore's `finalEndedAt` is saved only after cleanup, so it needs no acknowledgement.
- **Refused:** running or unrecognized records, Explore records without current final-end evidence, legacy Explore records (they carry no source association), operator-abandoned records (repair after abandonment is separate work), unassociated legacy records, skipped activity, corrupt or ambiguous identity, an alternate or unverifiable state directory, and a record that changed during the repair.
- **Old A cannot clear newer B.** While B holds the lease repair fails promptly. After B crashes and its lease is cleared by hand, B's saved `running` record still blocks the removal until a supported recovery ends it. A later attempt of the same task replaces the earlier one: only the current attempt counts, and earlier attempts stay in `activityHistory`.
- **Bounded bookkeeping only.** The latest `activity.sync` (`source: "repair"`) and one `activity-repair` event per finished attempt. If the "pending" checkpoint cannot be saved nothing is changed; if the confirmation cannot be saved the status is `unknown` and the record is not left claiming `confirmed`. Lifecycle facts, outcomes, reports and retained work are never changed.
- **No fencing.** Repair neither stops nor waits for requests already accepted by GitHub, so it cannot promise exactly-once effects, bounded staleness or that a final read proves settlement. A delayed old request can re-add the label after a repair; run it again after effects settle.

Repair neither abandons, resumes, clears leases, terminates descendants nor publishes. Supported recovery (`--resume-checks`, `--retry-setup`) may be used first under its existing guards; crash resolution that needs abandonment stays unavailable to repair here. Saved state is never edited by hand as part of this procedure.
