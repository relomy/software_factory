# A retry is a new run of the same task; the ended record is archived

Status: implemented in #289.

## Context

The task id is deterministic from repository and issue (`issueTaskId` in `coordinator/issue-task.ts`). One record per task id lives at `<state dir>/<taskId>.json`. The Glossary already says a task can have several runs, but the code stores only one. A same-id start currently collides with the existing state record and run storage directory. The task branch inside a run repository also uses the task id, but does not collide for a brand-new run repository.

## Decision

- A retry starts a new run of the same task, which may be seeded from the archived run's commits. In the MVP it is not seeded.
- The ended record is copied byte for byte to `<state dir>/archive/<taskId>/<old run id>.json` with owner-only permissions, its sha256 recorded, then atomically replaced by the new run's record. It is never edited.
- The old run repository and its evidence are never written or deleted, and the new run uses separate storage.
- The new record carries `retryOf: { runId, archivePath, digest, status, reasonKind }` and a run number.
- A task has at most 3 runs; a retry run that ends `failed` counts toward the cap and is not itself retryable in the MVP.
- Admission, the lease and every refusal rule are unchanged. A refusal leaves everything untouched.
- Each retry run posts a new run report comment with a marker distinct per run. It opens with "Retry of run <id> (ended <status>/<reasonKind>)". For `checks-failed`, use the retry basis (`pre-existing` or `setup`) in place of the reason kind. The old report stays visible and unedited as context for the fresh model.

## Considered options

- A suffixed task id: rejected because the `factory/<taskId>` branch, PR marker, `status`, `repair-activity` and Review's lookup all key on the id, and the id would stop naming the logical unit.
- A new attempt inside the same run: rejected because the starting commit is pinned per run (see the Glossary), and a run id identifies one execution.
- Editing the ended record in place: rejected because it destroys evidence.
- A separate `agent:retry` label: rejected by the operator on 2026-11-19 because one request is simpler on a phone and saved state is already the authority.
- Updating the old report comment in place: rejected by the operator on 2026-11-19 because the fresh model reads issue comments and needs the original question or failure as context.

## Consequences

- Each run keeps its repository on disk until the operator removes it.
- Each retry adds a new report comment and the old one stays.
- Stale `agent:needs-attention` still needs `repair-activity`.
- `status` does not yet list archived runs.
- A retry that fails technically counts toward the cap and is not itself retryable.

## Superseding decision 2026-12-04 (#660)

Supersedes the consequence that a stale `agent:needs-attention` still needs `repair-activity`. The `repair-activity` command is removed (see [ADR 0007](0007-canonical-only-activity-admission-refusal-and-local-abandonment.md#superseding-decision-2026-12-04-660)), and label repair is manual: see [Manual label repair](../coordinator/issue-activity.md#manual-label-repair).

## Amendment 2026-12-05 (#777)

A `checks-failed` end now saves a reason kind ([ADR 0009](0009-github-requests-operations-coordinator-decides.md#amendment-a-checks-failed-end-saves-its-reason-kind)). For a retry of one, `retryOf.reasonKind` carries the basis its saved kind implies (`pre-existing` or `setup`), and the retry line still names that basis. A retry of a `checks-failed` record saved before reason kinds keeps `retryOf.reasonKind` null, as before. The archived record keeps its saved kind unedited.

## Amendment 2026-12-06 (#221)

Operator decisions of 2026-12-06 on [#221](https://github.com/relomy/software_factory/issues/221#issuecomment-7458750275). The decision that "a retry run that ends `failed` ... is not itself retryable in the MVP", and the matching "Consequences" bullet ("A retry that fails technically counts toward the cap and is not itself retryable"), are superseded. A retried run that ends `failed` counts toward the cap of 3 and is itself retryable until the cap is reached; the cap is the bound. The retry stays the same route on the same task id: no separate attempt identity, label or task-id suffix. The retry line and `retryOf` name each widened basis (`invalid-result`, `failed`, `correction-budget-spent`, `unknown-failures`); a `failed` end has no reason kind, so its line and `retryOf.reasonKind` name the basis `failed`. See [ADR 0009](0009-github-requests-operations-coordinator-decides.md#amendment-retry-widens-to-invalid-result-failed-abandoned-and-two-checks-failed-kinds).

## Amendment 2026-12-06 (#858)

An unusable model result now ends `failed` with a fault kind, not `needs-human` ([ADR 0009](0009-github-requests-operations-coordinator-decides.md#amendment-a-factory-fault-stops-as-a-fault-and-a-transient-one-is-retried-once-inside-the-run)), so the retry basis `invalid-result` named in the amendment above is gone: such a run retries on the basis `failed`, in its retry line and in `retryOf.reasonKind`, whether or not the `failed` end names a fault kind. A `needs-human` record saved with `invalid-result` before this change keeps retrying without new input, on the same basis `failed`. An automatic retry inside a run starts no new run and does not count against the cap of 3.
