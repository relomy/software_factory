# Coordinator

Optional host telemetry is disabled by default. See [Langfuse observations](../docs/coordinator/observations.md) for configuration, delivery bounds and synthetic manual verification.

Operator how-to for `coordinator/cli.ts`: run a command, read its exit code, recover a run. Flags and their combinations live in the usage text and option validation of `cli.ts`; this file does not restate them. For how a run flows, read [docs/architecture.md](../docs/architecture.md). Terms (source repository, run repository, task workspace, starting commit, end statuses) are in [GLOSSARY.md](../GLOSSARY.md).

## Install

Run `npm run setup` once per checkout (see its script in `package.json`), then `npm test`. The Sandcastle runner needs macOS (Seatbelt). Codex needs a task-owned Codex home (see [ADR 0003](../docs/adr/0003-task-owned-codex-home-for-auth.md)); Claude uses [private subscription provisioning](../docs/coordinator/claude.md). The fixture runner is the default.

## Commands

The deterministic fixture run needs no model, repository or GitHub. It runs scripted implementation, checks, review and correction outcomes and ends `needs-human` with a recorded question:

```sh
node coordinator/cli.ts run --task coordinator/fixtures/human-question.json
```

Implement an issue. The issue's title, body and comments are fetched once and become the request; the repository needs a `.factory.json` ([target-repos.md](../docs/coordinator/target-repos.md)):

```sh
node coordinator/cli.ts run --issue 123 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

A direct `--issue` run also reports activity on the source issue with the `agent:in-progress` label when it runs in the canonical state directory with writers. Manual tasks (`input.sourceIssue` or `--source-issue`), PR reviews (`--source-issue`) and supported resumes use the same lifecycle when they carry an explicit source issue; every other run prints a visible skip. See [issue-activity.md](../docs/coordinator/issue-activity.md) for what the label does and does not mean.

Run a local task file on an explicit branch (add `--no-writers` to `--issue` runs to skip all GitHub writes):

```sh
node coordinator/cli.ts run --task /path/to/task.json --runner sandcastle --repo /path/to/project \
  --branch factory/task-123 --model <model> --codex-home <codex-home>
```

Review an existing factory pull request (needs a `--task` file; see [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#reviewing-an-existing-factory-pull-request)):

```sh
node coordinator/cli.ts run --review-pr 45 --task /path/to/task.json --runner sandcastle --repo /path/to/project \
  --branch factory/review-45 --model <model> --codex-home <codex-home>
```

### Review a factory pull request

Review an open factory pull request without a task file ([run-lifecycle.md](../docs/coordinator/run-lifecycle.md#reviewing-an-existing-factory-pull-request)):

```sh
node coordinator/cli.ts review --pr 45 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

`review` takes the same `--repo`, `--runner`, provider, model, auth, `--state-dir` and `--deadline-minutes` options as `run`; it takes no `--task`, `--source-issue`, `--branch`, `--no-writers` or resume option. It reviews any open same-repository PR on any branch. Verified factory publications inherit their saved source association; unmarked PRs run with a visible `missing-association` skip. Review pushes fixes with an expected-SHA guard and reports its verdict in a review comment. Human and delegate PR descriptions and draft status are preserved.

A review of an allowlisted repository can also drive a headless browser ([browser-validation.md](../docs/coordinator/browser-validation.md)); provision it once per host.

- **Identity comes from the saved run record, never from pull request text.** The pull request must be open and have its head in the same repository (not a fork). An unmarked pull request is eligible and runs with no source association; its issue activity is skipped. When the pull request carries a factory marker (`software-factory-run:<task id>`), the marker locates a saved run record whose publication facts must verify the pull request: `publication.pullRequest.number` and `url` must name pull request 45 in the `--repo` origin, and `publication.branch` must equal both `factory/<task id>` and the pull request's current head branch. The saved head commit and base branch are not compared. Only the verified saved association becomes the review's source issue (`Closes #N` and other text are never read).
- **Refusals** (a closed or merged pull request, a fork, or a present factory marker that is malformed, ambiguous, missing its saved run record or publication, or otherwise unverifiable) name the reason and happen before the lease or any record exists: no `runId`, no ended-run summary ([Ended-run output](#ended-run-output)).
- **Each request is a new review.** It mints a fresh task id (`review-<pr>-<8 hex>`) and branch `factory/<that id>`, and never modifies the saved run's record, report or retained work. A review that ends unresolved is refused by managed admission like any other run until it is resolved.

Investigate an issue and post a report ([explore.md](../docs/coordinator/explore.md)):

```sh
node coordinator/cli.ts explore --repo /path/to/project --issue 133 --model <model> \
  --codex-home <codex-home>
```

Start Implement, Explore or Review from GitHub instead of a terminal with the **Factory dispatch** workflow; it runs these same commands on the operator's runner. See [docs/ci.md](../docs/ci.md#factory-requests), including how to recover after cancelling a run from Actions.

Inspect local state (read-only: no lease, no GitHub, no recovery):

```sh
node coordinator/cli.ts status [--state-dir <path>] [--task-id <id>] [--json]
```

The overview lists human handoffs and uncertain ownership first, then potentially in-flight tasks and recent outcomes (ten in the human view; `--json` lists all). An Explore record with a terminal termination but unresolved final-end evidence is flagged for attention when ownership is uncorroborated. `--task-id` shows detail with evidence paths and each recovery prerequisite assessed individually. A path's presence does not establish its integrity or recovery eligibility, and missing metadata or old activity does not prove a process is gone or stalled. Local human-action state can lag GitHub. `status` exits 0 for a complete inspection (including attention items and no matches), 1 for an incomplete one, 2 for invalid arguments.

The task deadline defaults to 15 minutes for `run` (`--deadline-minutes`). The per-command limit for setup and checks is `COMMAND_TIMEOUT_MS` in `sandcastle-runner/runner-settings.ts`.

Model actions accept `--provider codex` (the omitted-provider default) and require
an explicit `--model`. Aliases pass through unchanged; there is no model catalog,
model default or fallback. For Claude, use `--provider claude --model <alias>
--claude-token-file <private file>` in place of Codex auth on any model command,
including task runs and standalone PR-head reviews. Do not combine Claude auth
with `--codex-home`; auth input is invocation-local and is never saved as identity.
See [Claude provisioning and limitations](../docs/coordinator/claude.md). The fixture runner
is a testing adapter and cannot select a provider.

New run and Explore records save `executionConfig.modelSelection` with the
requested provider and model before model work. Every phase and the single native
same-session result repair retain it. A fresh run, Explore or PR-head review
selects independently. On supported recovery, omitted provider/model flags use
the saved pair; matching flags are accepted and conflicting flags refuse before
runner creation. Other recovery identity/configuration gates still apply.

Resolved identity is optional metadata, separate from the requested alias.
Codex native session turn-context records can supply a model with session/path
provenance. Missing, unreadable, malformed, conflicting or multiple-model evidence
is unknown; session IDs, usage and advertised lists do not establish a model.
Each turn retains its observation, so an alias is never treated as a permanent
backend pin. Metadata does not affect result validation, repair or verdicts.

Legacy checks and Explore publication replay keep their existing gates without
requiring new model identity. Before review or correction, legacy model work
requires a recorded provider/model, or a recorded model plus a clean historical
coordinator revision whose runner blob is the known Codex-only baseline
(`bd5b0a8c01b071076765c0398393a7d2a9f75003`). Missing historical git objects,
unknown revisions, dirty historical code and `runner: sandcastle` alone cannot
prove a provider. Such work refuses with a new-run instruction; current flags
cannot supply missing history. No legacy configuration is rewritten, and the
coordinator revision gate is not relaxed. No crash model restart is added.

## Ended-run output

`run`, `review` and `explore` print one JSON summary when an execution ends. Its `taskId` names the work; its `runId` (the [run ID](../GLOSSARY.md)) identifies the execution that just ended, the same id recorded for it in the saved state's `diagnosticsRunIds` and its `diagnostics/<task>/coordinator-lifecycle.jsonl`. A recovery of the same task prints a new `runId`. A command refused before an execution starts (a lease conflict, a task that already has a saved record, or a `review` request that fails validation) prints only the error, no summary and no `runId`: a saved record that does not name the invocation's run id belongs to another execution and is never printed as this one's result. The factory workflow's Actions summary greps the output for these two keys.

## Exit codes

The `status` string in the JSON summary is the source of truth; `exitCodeForStatus` in `coordinator/cli-output.mjs` maps it.

| Exit code | End status                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------ |
| 0         | `human-review`, any completed status (including legacy `readiness-complete` and `triage`)        |
| 1         | `failed` (also any thrown error)                                                                 |
| 2         | `checks-failed`                                                                                  |
| 3         | `needs-human` (every reason kind)                                                                |
| 4         | Review request refused before a run starts (`not-open`, `cross-repository`, `unverified-marker`) |

Exit 0 does not always mean a ready pull request: see `human-review` in the glossary. Exit 4 is used only for explained Review eligibility refusals; operational errors remain exit 1. `explore` exits 0 or 1 ([explore.md](../docs/coordinator/explore.md#outcome-and-exit-code)).

## State directory and lease

State, evidence and the single-active-task lease live in `~/.local/share/software-factory/coordinator/` by default; `--state-dir <path>` selects a separate coordination domain. The lease is the file `active-task.lock` (task id, pid, acquire time) and serializes all tasks sharing one state directory.

A crash or uncertain cleanup leaves the lock in place on purpose. Verify that the previous execution **and all its children** stopped before manually removing it. Coordinator PID absence, terminal saved status, a kill request and an empty original process group do not establish that fact: descendants can detach. Keep launches and competing recovery quiet during inspection. Retain the run repository, state and evidence. Clearing a lock does not resolve the saved running record it belonged to: a managed `--issue` run in the canonical directory is refused while another unresolved record exists there ([issue-activity.md](../docs/coordinator/issue-activity.md#admission-and-unresolved-work)). Evidence files are owner-only and are never deleted automatically ([sandbox-boundaries.md](../docs/coordinator/sandbox-boundaries.md#result-evidence)).

Execution cleanup has a separate 30-second bound after success, error or cancellation, reusing Explore's existing cleanup/publication window. Native shutdown requests an immediate kill; this window allows child-close notification and filesystem cleanup without waiting another five-minute command or ten-minute model turn. Expiry retains exclusion; it never establishes termination. Repeated cleanup shares the original outcome, so a later native no-op cannot erase uncertainty. The lock and saved record retain `cleanupError`; saved execution/publication recovery with that error is refused. After independently verifying termination, retain the old evidence and start a new run.

**Native limitation (#162):** Sandcastle 0.14.0 performs best-effort process-group cleanup; a credential-free probe (`node coordinator/termination-seatbelt-probe.ts`) demonstrates a detached child surviving successful close. Successful close permits normal completion and lease release, but does not prove descendant termination. Task workspaces, baselines and runner-owned temporary material are retained. Sandcastle removes its private sandbox directories inside close, and session capture or deletion can race a surviving writer. The original stronger termination and deletion-order guarantee is not satisfied. Actual close failures and timeouts retain exclusion and prevent Explore publication. See [ADR 0008](../docs/adr/0008-native-cleanup.md).

## Abandoning a stranded execution

`abandon` records that an operator retired one saved engine or Explore execution. It is purely local: it needs no GitHub credential and works in any `--state-dir`. It starts no model, runner or reporter, publishes nothing, writes no label, deletes no repository, evidence or cleanup storage, and terminates no process. Use it after you have decided that supported recovery is not wanted or not possible.

1. Inspect: `node coordinator/cli.ts status --state-dir <path> --task-id <id>` shows the saved outcome, the lease, the run id, and the record's `Content digest`. Saved status and lock absence are not proof that the coordinator or its descendants (sandbox, model, checks processes) stopped.
2. Stop the descendants yourself and keep launches and any competing recovery quiet.
3. If `active-task.lock` is left over, read its owner and remove it by hand only when you are sure nothing holds it. `abandon` never removes, takes over or waits on a lease: any existing lease, including a stale or malformed one, refuses it immediately.
4. Choose: supported recovery (`--resume-checks`) where it applies, otherwise abandon. `explore publish` only publishes a retained Explore report; it never resolves a stranded execution.
5. Copy the suggested command from `status`, replace its reason placeholder, and run it. Optionally supply `--evidence <reference>`; JSON status exposes the command and argument list as `suggestedAbandon`.

```sh
node coordinator/cli.ts abandon --state-dir <path> --task-id <id> \
  --reason "<why this execution is being retired>" \
  [--evidence "<where you recorded the inspection>"] \
  --attest-stopped --expected-digest <Content digest from status> \
  [--expected-run-id <run id from status, required when status shows one>]
```

`--attest-stopped` states that the selected coordinator and its descendant and sandbox work stopped. The command takes the same state-directory lease as any run, reloads the record, and refuses if its digest or recorded run identity changed since you inspected it, or if it was already abandoned. Other unresolved records in the directory do not block it. Save is atomic: it either records the decision with the end facts or fails with the prior record intact, and the lease is always released.

What it records and preserves:

- One `operator-abandoned` event in the record's `events`: reason, time, execution identity, prior outcome and phase, prior errors, your attestation and any supplied evidence reference. It is the authoritative operator decision, not a new status.
- A `running` engine record becomes the existing `failed` (finished phase and time set, the prior phase kept as `failedPhase`, an error naming the operator abandonment). Every other engine outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, ...) keeps its status, error, finish time, findings and report.
- An Explore record with no `terminationReason` becomes `interrupted`; every non-null reason is unchanged. `endedAt` records your decision time, set only if absent.
- All phase history (including unfinished started entries), repositories, heads, work, reports, publication facts and diagnostics stay. The recorded end time is the decision time, not when processes stopped, and no cleanup or publication success is implied.

An abandoned engine attempt is refused by both resume paths and by `classifyRecovery`. A saved Explore report can still be published with `explore publish`; that never restarts investigation, clears the abandonment or creates a new attempt. `status` shows the decision beside the original outcome. Later label repair, if you want it, is a separate request ([Repairing a stale activity label](#repairing-a-stale-activity-label)): abandonment does not touch labels and repair does not abandon. For a legacy Explore record that blocks managed admission, abandonment is also the one-time cleanup: an abandoned Explore record with trustworthy evidence counts as resolved for admission, without implying cleanup happened.

## Repairing a stale activity label

`repair-activity` removes a stale `agent:in-progress` label from the source issue of a **safely ended or explicitly abandoned** engine or Explore execution, without rerunning anything. It is canonical-only: `--state-dir` may be omitted or name the canonical directory through any physical alias (absolute, relative, `..`, symlink); any other directory is refused, never replaced by canonical state, and no directory is scanned.

```sh
node coordinator/cli.ts repair-activity --task-id <id> \
  [--acknowledge-uncertainty "<what you inspected>"] [--state-dir <canonical path>]
```

1. It takes the state-directory lease exactly once. A held, stale or malformed lease refuses immediately; repair never clears or takes one over. Clear a stale lease yourself only by the [stranded-lock procedure](../docs/coordinator/issue-activity.md#stranded-lock), with launches and competing recovery quiet.
2. Under the lease it freshly reloads the selected record and every other recognized record in the directory, then reads the issue's complete current labels. A saved task's labels are never replayed: only current facts decide, and every retry (at most one, inside a fixed 10-second budget) reloads both again.
3. It removes the label only when the selected record is a saved terminal engine outcome, an Explore record with final-end evidence (`finalEndedAt`) or a record with trustworthy [operator-abandonment evidence](../docs/coordinator/issue-activity.md#repair-after-abandonment), with a valid source association, activity enabled and a consistent current attempt, and no other record is unresolved (running, corrupt, mismatched, unassociated legacy, or Explore without final-end evidence or abandonment). A missing or already-correct label is a verified no-op. Only the named label is changed; unrelated and concurrently added labels stay.

It refuses a running or unrecognized record, an Explore record with neither final-end evidence nor trustworthy abandonment (a crashed or legacy one), a record whose abandonment evidence is corrupt, ambiguous or about another execution, unassociated legacy records, skipped activity, corrupt or ambiguous identity, and a selection that changes while it runs. It never abandons, resumes, terminates descendants, deletes retained work, publishes reports or rewrites an outcome, and `status` stays read-only. Supported recovery (`--resume-checks`) may be used first, under its existing guards, and needs no abandonment. An unresolved crash that cannot be recovered is first explicitly abandoned ([above](#abandoning-a-stranded-execution)); the repair is then requested separately, needs no `--acknowledge-uncertainty` (your attested abandonment is the evidence, recorded as `basis: "operator-abandonment"` in the repair event), and still refuses while any other record is unresolved. Abandonment never repairs a label, and a repair never abandons.

A terminal engine outcome alone does not prove the process finished cleanup. For an engine record, repair requires the execution's diagnostics to record that the process ended; without that record it refuses until you have inspected and stopped any remaining work and pass `--acknowledge-uncertainty` with a note, which is saved in the record's bounded `activity-repair` event. State changes only by that bookkeeping: `activity.sync` (with `source: "repair"`) and one `activity-repair` event per finished attempt.

Exit 0 means the label is confirmed absent (`confirmed`) or was already (`unchanged`). Exit 1 is a refusal, `failed` or `unknown` (an effect may have happened and could not be confirmed, or its confirmation could not be saved); none of these changes a lifecycle fact, and an unsaved confirmation is never claimed. Run the command again later: a delayed request already accepted by GitHub cannot be fenced, so a stale label can reappear until it settles, and a fresh repair converges from then-current facts. The writer credential rule is the run's (`FACTORY_WRITER_TOKEN`, otherwise your `gh` login), host-side only. Repair does not require the current credential mode or login to match the identity saved with the execution (a token may have changed since): the identity it ran under is recorded in its `activity.sync` diagnostic and `activity-repair` event, and the saved `writerIdentity` is left alone.

## Recovery

### Resume implementation publication

After a failed publication, resolve the blocker shown in Actions and reapply
`agent:implement` on the source issue. Reapplying the label, or manually
dispatching `implement`, routes by saved state. A `publication-started` record
uses publication recovery: the coordinator reopens the recorded run
repository, reruns its saved checks and hook gate against the exact saved
commit, and reconciles the branch, pull request and outcome report. A check or
hook failure ends the attempt for operator attention. Recovery uses the saved
configuration and needs no model credentials. Once the draft is available,
request Review on it to continue. If review already published its final commit
and only the outcome report failed, recovery checks that final commit and
verifies the published branch and pull request before retrying the report.

The routed request is available on the factory host as
`node coordinator/cli.ts run --issue <number> --repo <checkout> --route-saved-state`,
with the ordinary Sandcastle and writer flags. The legacy
`--recover-publication` flag remains available for publication-only recovery.
Without a saved record, the
request is a first implementation. An eligible ended run starts a fresh retry
from the current `main` tip; its old record is archived. The retry rules and
fixed refusal reasons are in [Retry](../docs/coordinator/run-lifecycle.md#retry).
An ineligible request is refused and its record is preserved. Publication
recovery keeps its existing refusal wording and ignores retry limits and new
input requirements. The Actions workflow makes no automatic retries.

New attempts retain the commit in the run repository at
`refs/factory/publication/<commit>` before contacting the publication
destination. A validated run repository can recover a deleted task branch
from that ref at the exact saved commit. If the recorded repository or task
workspace is missing or changed, inspect the saved record and restore its
exact storage before retrying. The coordinator refuses conflicting branch or
pull request state.

For a failed publication that needs operator action, the coordinator clears
`agent:in-progress` and sets `agent:needs-attention` when its writer can still
access GitHub. [Create both activity labels once per repository](../docs/coordinator/issue-activity.md#what-the-label-means).
If label reconciliation fails, use the task-specific
`repair-activity` command in the Actions summary on the factory host after
verifying the execution stopped. For unattended repair, point
`FACTORY_WRITER_TOKEN_FILE` at the private writer credential file when running
the printed command.

| Situation                                                        | Command                                         | Notes                                                                                                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Run ended `checks-failed`, or was interrupted after implementing | the original `run` flags plus `--resume-checks` | Same task identity and configuration. Skips implementation; reconciles the ended-run report on completion.                                 |
| Explore result not yet on GitHub                                 | `explore publish`                               | Reconciles by marker; never reruns the model.                                                                                              |
| Failed `--review-pr` run                                         | a fresh `--review-pr` run                       | Not resumable; use a new `--branch` and task id.                                                                                           |
| Stale `active-task.lock`                                         | remove by hand, only when safe                  | See above, [the stranded-lock steps](../docs/coordinator/issue-activity.md#stranded-lock) and [Abandon](#abandoning-a-stranded-execution). |
| Stranded execution that cannot or should not be recovered        | `abandon`                                       | Local only; see [Abandoning a stranded execution](#abandoning-a-stranded-execution).                                                       |

A run that was abandoned is never recovered: `--resume-checks` refuses it before anything is reopened. A new deliberate execution needs a new task id.

Refusals (an interruption before the implementation result, a model-sandbox setup failure, a missing run repository) and the full mechanics are in [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#recovery).

## Where the rest lives

| Branch                                       | File                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `.factory.json`, setup and check semantics   | [docs/coordinator/target-repos.md](../docs/coordinator/target-repos.md)             |
| Phases, correction, end statuses, publishing | [docs/coordinator/run-lifecycle.md](../docs/coordinator/run-lifecycle.md)           |
| Mounts, guards, hooks, evidence              | [docs/coordinator/sandbox-boundaries.md](../docs/coordinator/sandbox-boundaries.md) |
| Explore                                      | [docs/coordinator/explore.md](../docs/coordinator/explore.md)                       |
| Prompt text and deviations                   | [coordinator/prompts/README.md](prompts/README.md)                                  |

## Claude subscription

Claude uses `--provider claude --model <alias> --claude-token-file <private file>`;
it requires no Codex home. See [private subscription provisioning and limitations](../docs/coordinator/claude.md).
Native cleanup retains exclusion on actual failure or timeout; authenticated acceptance is #167.
