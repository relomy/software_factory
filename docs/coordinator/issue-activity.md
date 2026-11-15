# Issue activity label

A direct `run --issue` execution adds the coordinator-owned `agent:in-progress` label to its source issue once the execution is durably accepted, and removes it during finalization from a saved terminal outcome. This page is the reference for what that label does and does not mean. Terms are in [GLOSSARY.md](../../GLOSSARY.md); the lease is in [coordinator/README.md](../../coordinator/README.md#state-directory-and-lease).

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

| `skipReason`                | When                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| `alternate-state-directory` | `--state-dir` names a directory other than the canonical one               |
| `scope-unverifiable`        | the directories' identity could not be inspected; nothing is guessed       |
| `no-writers`                | `--no-writers`: no GitHub writes, scope and publication unchanged          |
| `fixture`                   | the fixture runner                                                         |
| `missing-association`       | no explicit source issue (task files and `--review-pr` for now)            |
| `association-changed`       | the supplied source issue differs from the saved one; it is not retargeted |

An absent canonical directory is not created just to skip an alternate run.

## Lifecycle

1. Under the lease, scope and admission are decided (below).
2. The run is accepted and saved with its `sourceAssociation`, `activity.policy` and a fresh `activity.attempt`.
3. Only then is the label added, within a fixed 10-second budget.
4. At every saved terminal outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, `triage`, `readiness-complete`) the existing terminal save and report happen first. The runner then closes, and the label is removed from the saved outcome, all still under the lease; the lease is released in a `finally`.
5. If the terminal outcome could not be saved, nothing is removed: the saved record still says `running`.

An engine resume (`--resume-checks`, `--retry-setup`) is a fresh attempt: its correlation is new, earlier end and removal evidence moves to `activityHistory` and the events, and never counts for the new attempt. The CLI associates only direct `--issue` runs, which are not resumable, so a CLI resume currently records `missing-association` and touches no label.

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
- an Explore record without trustworthy final-end evidence (a saved `terminationReason` and a `finalEndedAt` timestamp; Explore does not save the timestamp yet, so existing Explore records block managed admission until it does).

A missing lock, a saved terminal outcome and a manually cleared stale lock are not proof that descendants or cleanup stopped, so none of them resolves a record. The run's own record is left to the existing resume guards. Unmanaged runs are never inspected or blocked.

This release has no automatic abandonment, saved-state editing, registry, second lock, daemon, adoption protocol or new lifecycle enum.

## Stranded lock

These steps are separate; none of them proves a process stopped.

1. **Inspect.** `active-task.lock` names the task id and pid. Check the process and its descendants (for example sandbox children) yourself.
2. **Clear safely.** Only when nothing it started is still running, remove the stale lock by hand.
3. **Recover or retire.** A supported resume continues recoverable work under its existing guards; otherwise retire the record with the local `abandon` command ([coordinator/README.md](../../coordinator/README.md#abandoning-a-stranded-execution)), which never touches labels. Until every other record in the canonical directory is resolved, managed admission is refused as above.

## Repair

`node coordinator/cli.mjs repair-activity --task-id <id>` is the explicit way to remove a stale label from safely ended engine work (how-to: [coordinator/README.md](../../coordinator/README.md#repairing-a-stale-activity-label)). It is canonical-only, shares the existing lease (taken once, never cleared or taken over) and the same `synchronizeActivity` observe/delta/verify function, and decides only from current local records and current remote labels.

- **Eligible:** a saved terminal engine outcome with a valid normalized source association, `activity.policy: "enabled"`, a current attempt that correlates with the saved `activity-attempt-started` event and diagnostic, no unresolved other record in the directory, and recorded evidence that the process ended. Without that evidence an operator acknowledgement is required and saved.
- **Refused:** running or unrecognized records, Explore records (until the Explore activity slice supplies lifecycle evidence), operator-abandoned records (repair after abandonment is separate work), unassociated legacy records, skipped activity, corrupt or ambiguous identity, an alternate or unverifiable state directory, and a record that changed during the repair.
- **Old A cannot clear newer B.** While B holds the lease repair fails promptly. After B crashes and its lease is cleared by hand, B's saved `running` record still blocks the removal until a supported recovery ends it. A later attempt of the same task replaces the earlier one: only the current attempt counts, and earlier attempts stay in `activityHistory`.
- **Bounded bookkeeping only.** The latest `activity.sync` (`source: "repair"`) and one `activity-repair` event per finished attempt. If the "pending" checkpoint cannot be saved nothing is changed; if the confirmation cannot be saved the status is `unknown` and the record is not left claiming `confirmed`. Lifecycle facts, outcomes, reports and retained work are never changed.
- **No fencing.** Repair neither stops nor waits for requests already accepted by GitHub, so it cannot promise exactly-once effects, bounded staleness or that a final read proves settlement. A delayed old request can re-add the label after a repair; run it again after effects settle.

Repair neither abandons, resumes, clears leases, terminates descendants nor publishes. Supported recovery (`--resume-checks`, `--retry-setup`) may be used first under its existing guards; crash resolution that needs abandonment stays unavailable to repair here. Saved state is never edited by hand as part of this procedure.
