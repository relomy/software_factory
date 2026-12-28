# Canonical-only activity, admission refusal, and local abandonment

Status: accepted 2026-11-15 (#153, with #154–#159); revisit if the factory gains more than one operator host or a real scheduler.

On 2026-11-21, we rejected a per-run label preflight in favour of one-time label setup documentation and a best-effort missing-label warning that preserves unattended GitHub access (Refs #340).

## Context

An operator cannot see from a source issue whether a factory execution is in progress. A crash leaves a saved `running` record and a stale label, and a saved terminal outcome does not prove that the coordinator's descendants (sandbox, model, checks) stopped. The factory has one or a few runs, not a distributed scheduling problem, so any answer has to stay small, keep retained work, and never turn a successful execution into a failure.

## Decision

- **The label is canonical-only.** `agent:in-progress` describes executions in this account's canonical state directory, identified by device and inode, never by path. Any other `--state-dir`, the fixture runner, `--no-writers` and an execution with no explicit source issue skip it visibly and unchanged. The label never restricts execution, and unmanaged overlap is allowed. Presence may be stale; absence proves nothing.
- **Admission refuses unresolved records.** Under its lease, a managed run is refused before anything is saved when another record of the same repository in the canonical directory is an unresolved `running` engine record, an Explore record with no final-end evidence or trustworthy abandonment, or an unreadable, corrupt or ambiguously named execution record. An unresolved record whose repository cannot be read blocks every repository. A missing lock or manually cleared lease resolves nothing. A refused admission exits 1, permanently. Admission accepts a saved terminal engine outcome as resolved, even though it does not prove descendants stopped, because otherwise every earlier run would block all new work; only repair demands more.
- **Legacy readiness artifacts are ignored.** Legacy `publication-*` and `answer-*` side files do not refuse admission or repair, even when damaged. A saved readiness parent or answer-child execution record counts like any other execution.
- **Local abandonment is the only way out of an unresolved record that no supported recovery ends.** `abandon` takes the operator's reason, evidence reference, an explicit attestation that the work stopped, the record's content digest and (when it has one) its run id. It saves one `operator-abandoned` event with the end facts in a single atomic write, never takes over a lease, waits only for one `prune` holds (bounded), and touches no label, report, model or storage. A running engine record becomes the existing `failed`; an Explore record with no termination becomes `interrupted`. No new lifecycle state exists, and an abandoned execution is never restarted.
- **Label repair is separate and explicit.** `repair-activity` removes a stale label for one ended execution after a fresh reload, with the correlated end of the process or an operator acknowledgement (an abandonment is that attestation). It records the writer identity used at repair time instead of enforcing the saved one.
- **Activity is best-effort.** Label failures, timeouts and uncertain HTTP effects are recorded as bounded diagnostics and never change an execution's outcome, report or publication.

## Consequences

- One unresolved record of the same repository in the canonical directory blocks managed admission for that repository until the operator inspects it and abandons or resumes it. A record saved before this feature that lacks final-end evidence needs the one-time `status` then `abandon` cleanup described in [issue-activity.md](../coordinator/issue-activity.md#legacy-explore-records).
- The operator carries the attestation: the coordinator cannot prove that descendants stopped, and abandonment says so in its saved note.
- The guard reads only the canonical directory's top-level records, so it costs one directory read per admission and never inspects other directories or hosts.
- Reversing this means redoing admission, repair, `status` and recovery, which all assume that one canonical directory, one lease for a run's repository and one saved abandonment event.
- Detail: [issue-activity.md](../coordinator/issue-activity.md), [run-lifecycle.md](../coordinator/run-lifecycle.md#operator-abandonment) and the [abandonment how-to](../../coordinator/README.md#abandoning-a-stranded-execution).

## Superseding decision 2026-11-16 (#168)

The evidence reference is optional. When supplied it is preserved in the abandonment event; when omitted it is absent. The reason, stopped-work attestation, digest and applicable run ID remain required.

## Superseding decision 2026-12-04 (#660)

Supersedes **Label repair is separate and explicit**. The `repair-activity` command is deleted. Repair is now manual: after `status` shows the execution ended, or after `abandon`, the operator removes the stale `agent:in-progress` label (and corrects `agent:needs-attention`) in GitHub. The reason is that the label never gates anything: the decision above says it never restricts execution, admission reads saved records rather than labels, and no other code read repair's bookkeeping, so a dedicated command only reconciled a label by hand-equivalent means. Deleting it also removed the last consumer of the writer token-file path, which the GitHub App writer (ADR 0013) does not serve. Admission refusal, local abandonment and best-effort activity are unchanged. Records saved before this change may still carry `activity-repair` events and `source: "repair"` diagnostics; nothing reads them.

## Superseding decision 2026-12-12 (#729)

Operator decisions on [#729](https://github.com/relomy/software_factory/issues/729), built by [#989](https://github.com/relomy/software_factory/issues/989) and specified in [#988](https://github.com/relomy/software_factory/issues/988).

- **The label target is the explicit activity target.** The item the activity labels are written to is the run's saved activity target (`ActivityTarget`: repository, number and kind, issue or pull request), separate from the source association that gives a Review its context. Implement and Explore target their source issue; a Review targets the pull request it reviews. "Explicit source issue" in the decisions above reads as "explicit activity target". Canonical-only scope, admission, abandonment and best-effort activity are unchanged.
- **`agent:needs-attention` means "a factory run on this item needs you".** It is no longer implementation-only. An implementation attempt that ends needing operator action sets it on the source issue as before; a Review sets it on the reviewed pull request when it ends `failed` or `needs-human`, not when it ends `checks-failed`. Any other Review end, `checks-failed` included, clears it. It stays a best-effort projection of saved state and never gates execution.
- **Manual repair names the target.** The operator corrects a stale label on the saved activity target, which may be a pull request. The warning, the Actions summary and `status` name it (`describeActivityTarget`), so the operator need not guess which item to edit.

## Superseding decision 2026-12-24 (#1411)

The owner could not tell from a factory pull request when the whole job was done: an Implement run marked it ready, then the receiver's automatic review started and usually pushed commits. The owner approved these decisions on 2026-12-24.

- **`agent:in-progress` on a factory pull request means the factory is still working on it; no label means the job has ended.** An Implement run adds it to its pull request when it opens the draft, and removes it when it ends unless the receiver's automatic review follows, in which case the label stays and the review removes it when it ends. A run the review will not follow (a local run, a run held for the owner, a pull request the review ledger already lists) removes it itself. An expected review that never starts has the label removed, with a comment, by the receiver.
- **`checks-failed` sets `agent:needs-attention` on a reviewed pull request.** This supersedes the decision of 2026-12-12 (#729), which named `checks-failed` as an end that clears it and gave no reason; no reason has been found. A Review that ends `failed`, `checks-failed` or `needs-human` sets it, so that "no label at all" can mean "done".
- **An Implement run that needs the owner after opening its pull request sets `agent:needs-attention` on the pull request as well as the issue.** A later clean end of that task, or a later successful Review, clears it.
- Unchanged: when a pull request is marked ready, whether a failed or held review leaves it ready or a draft, and that no label ever gates a run.
