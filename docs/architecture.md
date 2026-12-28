# Architecture

How a factory run flows through `coordinator/`, and where its seams and guards sit. Terms are defined in [GLOSSARY.md](../GLOSSARY.md); each decision links to the reference doc that holds the detail.

## The pipeline

```
source repository (--repo)
        |  pin starting commit
        v
run repository ---- task workspace (Sandcastle worktree on the task branch)
        |
        v
  engine.ts: runTask -- one lease per repository, one state file per task
        |
 implementation -> checks -> hook gate -> publish draft PR -> review -> final checks -> ready PR
                                   ^  |                                         |
                                   |  +-- baseline re-run labels failures       |
                                   +------------ correction (shared budget of 2) <-+
        |
        v
end status + ended-run report + JSON summary + exit code
```

- The engine in `coordinator/engine.ts` owns policy: phase order, the shared correction budget (`MAX_CORRECTION_CYCLES`, defined in `coordinator/check-correction.ts` with the correction decision), attribution, the hook gate, the per-repository lease, state persistence and the end status. [ADR 0002](adr/0002-sandcastle-is-the-execution-layer.md) records why Sandcastle executes and the factory decides.
- `runTask` keeps the lease, the state load and the cleanup. It calls `coordinator/run-task-preparation.ts` (the run modes it refuses to combine, and the execution config the run records), `coordinator/saved-run-resume.ts` (`resumeOrStartRun`: the saved run, resumed or started, with the retry archive in place), `coordinator/run-start.ts` (the facts of this invocation seeded into the loaded saved run), `coordinator/drive-run.ts` (the closures of one run, built where `runTask` used to define them, and the flow over them), `coordinator/run-flow.ts` (the main flow and the error finalization: implement, check, correct, publish, review, and how a failure ends the run) and `coordinator/phase-execution.ts` (one phase end to end: the history entry, the runner call, the saved result and the observation), `coordinator/check-correction.ts` (attribution, the correction cycle, the hook gate and the final checks), `coordinator/invalid-result-ending.ts` (the end of a run whose model result report was unusable: `failed`, a factory fault), `coordinator/transient-fault.ts` (the closed list of transient causes; `phase-execution.ts` retries a phase once for one) and `coordinator/review-publication.ts` (the draft pull request and the final review) where it used to define those steps.
- A new Sandcastle run first creates a run repository pinned to the starting commit. Every later phase, guard and sandbox uses it; the source repository gets no sandbox write grant ([sandbox-boundaries.md](coordinator/sandbox-boundaries.md#repositories-and-sandboxes); [ADR 0006](adr/0006-independent-run-repository-no-source-fallback.md)).
- Managed executions in the canonical state directory add and remove an `agent:in-progress` label on their [activity target](coordinator/issue-activity.md#entry-paths-and-the-activity-target) (the source issue, or for a Review the reviewed pull request), refuse admission while another record of the same repository there is unresolved, and can be abandoned locally ([issue-activity.md](coordinator/issue-activity.md); [ADR 0007](adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md)).
- `run --task` and `run --issue` start at implementation. `--review-pr` starts at checks on the pull request head. Without a `publication` option the engine runs review locally and ends without a pull request.
- Checks run `.factory.json` commands and attribute each failure against a baseline run on the starting commit. Only `introduced` failures and hook-gate rejections reach correction ([run-lifecycle.md](coordinator/run-lifecycle.md#check-attribution)).
- `docs/coordinator/run-ends.md` before adding or changing how a run ends: a status, reason kind, stop category, exit code or label.
- Statuses and reason kinds: `human-review`, `needs-human`, `checks-failed`, `failed` and the rest are in the glossary; the run outcome (`coordinator/run-outcome-read.ts`) maps them to exit codes, to the `failed`, `needsOperatorAction` and `awaitsHuman` facts and to retry eligibility.
- An implement run that ends `human-review` also saves a handoff tier (`handoff` in run state: tier, reasons, head), which the ended-run report shows and the review comment opens with. Publication saves the changed files and their head (`publishedChanges`), and `finish` (`coordinator/run-outcome.ts`) applies the rules in `coordinator/handoff-tier.ts`, with the repository's additions from `.factory.json` as saved in `executionConfig.handoff` ([target-repos.md](coordinator/target-repos.md#handoff-tier-rules)). The review comment is posted before `finish`, so it applies the same function to the same saved facts. A run that published nothing has no changed files, so it is `full-review`. When the reviewer committed, the final review also saves the diff of each such commit (`reviewerChanges`: the reviewed head, the head it left and the changed files), and `coordinator/reviewer-change.ts` turns them into the reason's files, lines, paths and compare link. The diff is saved only when the reviewer's commit builds on the head it reviewed without a merge in between, and an unreadable diff is left unsaved, so the reason stays "the reviewer committed a change". The reason never changes the tier.

## Seams

The engine also accepts an optional host `observer` (`attempt`, `run`, `detail`, `flush`), defaulting to no observation. The Langfuse adapter and network-free recording transports use only closed lifecycle facts; delivery happens after execution settles. See [observations](coordinator/observations.md) for opt-in, privacy and bounds.

The engine reaches the outside world through injected seams, so the whole workflow runs in tests without a model, GitHub or Sandcastle.

| Seam                               | Production adapter                                                                                                                                        | Fake                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `phaseRunner.run(phase, context)`  | `SandcastlePhaseRunner` in `coordinator/sandcastle-runner.ts`                                                                                             | `FixturePhaseRunner` in `coordinator/fixture-runner.ts`, scripted outcomes keyed by head |
| `publication` (`{ git, tracker }`) | `createProductionPublication` in `coordinator/publication.ts`: a git publisher plus the `gh` tracker                                                      | tests pair `createGitPublisher` on a temporary git repository with a fake tracker        |
| `gh` command runner                | `createGhRunner` in `coordinator/gh/command-runner.ts`, which `createGhTracker` (`coordinator/gh/tracker.ts`) and the writers in `coordinator/gh.ts` call | tests inject a fake runner and never touch GitHub                                        |
| activity label tracker             | `createGhTracker`'s label operations in `coordinator/gh/issue-labels.ts`, used by `synchronizeActivity` in `coordinator/activity/synchronisation.ts`      | tests inject a fake tracker ([issue-activity.md](coordinator/issue-activity.md))         |

Writer identity (the GitHub App for every factory run, through the `factory_ops` receiver or `scripts/factory-as-user.sh`; the operator's credential or `gh` login only for attended runs outside the factory user) is defined in [writer-identity.md](coordinator/writer-identity.md).

### Publication adapter

The coordinator injects `{ git, tracker, base?, closes? }`. The base defaults to `main`. A closing reference such as `#8` or `owner/repo#8` links the source issue for closure on merge.

Before any model phase, a new implement run with writers also reserves its task branch: `reserveBranch` pushes the starting commit to `factory/<task id>` without force, lease or hook, and a failure of that push does not end GitHub access ([Branch reservation](coordinator/run-lifecycle.md#branch-reservation)). Publication recovery accepts a remote branch at the starting commit.

Publication reads the remote ref before pushing and verifies afterward that it points to the intended commit. Independent publication leases against the expected remote SHA or expected absence, and a review update requires an existing branch and refuses an unexpected remote head.

The tracker deduplicates review comments by marker, and confirms `bodyPresent` only when it posts the requested body or finds that exact body already present; an ID alone gives no body confirmation.

The Git adapter awaits the idempotent `onPush` callback after preflight and hook validation and immediately before transport, so the coordinator persists that the outcome may be uncertain even if the command later fails; the coordinator also calls it when the remote already has the intended commit.

## Sandboxes

`coordinator/task-sandboxes.ts` opens Sandcastle sandboxes on one task workspace. They differ only in their mounts and env, and the review sandbox in one added Seatbelt rule:

| Sandbox  | Serves                                        | Distinct mounts                                                                                                                     |
| -------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| model    | implementation, review, correction, git reads | none beyond the common set; no `/tmp`                                                                                               |
| checks   | one checks attempt, fresh each time           | host `/tmp`, writable ([ADR 0004](adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md))                                           |
| baseline | checks on the starting commit                 | its own throwaway worktree; same options as checks                                                                                  |
| review   | an opted-in review, fresh each time           | provisioned browser tooling, read-only; the Chromium rendezvous rule ([ADR 0014](adr/0014-native-mach-grant-on-sandcastle-0-18.md)) |

For a target on the host-side allowlist, `coordinator/browser-review-runner.ts` (its grant, guidance, screenshot, startup, target and visual-evidence modules are private in `coordinator/browser-review-runner/`) extends the Sandcastle runner so that the review agent, in a standalone review or inside an implementation run, runs in the review sandbox ([browser-validation.md](coordinator/browser-validation.md)). Explore, publication recovery and other targets use the Sandcastle runner unchanged.

Every sandbox mounts the task-owned runtime directory, uv cache and Codex home ([ADR 0003](adr/0003-task-owned-codex-home-for-auth.md)), plus read-only git files. `.factory.json` `setup` runs in each sandbox as it opens ([target-repos.md](coordinator/target-repos.md)). Mount and environment detail is in [sandbox-boundaries.md](coordinator/sandbox-boundaries.md#environment-mounts-and-auth).

## Guards

- Source-git guard (`coordinator/source-git-guard.ts`): read-only mounts of `HEAD`, `packed-refs` and `description`, plus before-and-after ref snapshots around every model phase and checks phase. Any change beyond the task branch fails the run ([ADR 0005](adr/0005-source-git-guard-prevents-with-mounts-and-detects-with-snapshots.md)).
- Standards review ([ADR 0020](adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md)): the implement run's `review` phase first runs `coordinator/sandcastle-runner/standards-review-turn.ts`, a read-only prose session on the same sandbox with no result schema. Its final message goes to the review's findings prompt as `{{standardsReview}}` and to the review comment as one collapsed section (`coordinator/standards-review-comment.ts`). Its commands stay out of the audit's command record (`reviewSessionCommands`); its usage counts with the phase. `--review-pr` starts none. The review that follows is short turns of one session on the pull request review's turn code ([ADR 0021](adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)): list the issue's points, check the change against them, findings, fix. Its commits go through the final checks and correction.
- Hook gate (`coordinator/hook-gate.ts`): re-runs the repository's `commit-msg` and `pre-commit` hooks, taken from the starting commit, over every model commit before a head is pushed or reviewed. A rejection is corrected within the shared budget ([run-lifecycle.md](coordinator/run-lifecycle.md#hook-gate)).
- Writer boundary: publication setup and the target pre-push hook run in a disposable Seatbelt validation repository. The host pushes the approved commit with the writer credential after validation succeeds ([ADR 0001](adr/0001-publication-setup-and-hook-run-host-side.md)).
- Trusted text (`coordinator/trusted-text.ts`, #883): a trusted author is one whose `author_association` is `OWNER` or `COLLABORATOR`, or the factory's own App. An issue or pull request written by anyone else is refused; comments by anyone else are dropped, and the run's error output reports their count, never their text. Every path that hands issue or pull request text to a model calls `coordinator/trusted-text.ts`.
- Conversation lock (`coordinator/request-lock.ts`): Implement and Explore lock the issue conversation as the run's writer; Review never locks, because GitHub refuses the App's own review comment on a locked pull request (HTTP 403). A refused lock (HTTP 403, 404, 410 or 422) is reported in the run's error output and does not stop the run. Locking needs the App's Issues write permission ([forwarded-requests.md](forwarded-requests.md)).
- Result contract: each model phase but the two reviews hands its provider (Claude or Codex) a result schema on every turn, so a turn ends in one schema-valid result, and a review's turns answer in `<factory-result>` blocks; a turn with no usable result is resumed once, then ends by phase ([run-lifecycle.md](coordinator/run-lifecycle.md#continuation-after-a-missing-result)).

## Factory slots

The `software-factory` design skill, kept outside this repository, names six service slots. These products fill them.

| Slot                   | Product here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket tracker         | GitHub Issues of each served repository, where an `agent:*` label requests work ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Ticket source          | No feedback button or error tracker. The operator and their agents file tickets by hand. The private `relomy/factory_ops` repository files some too: its [scheduled jobs](https://github.com/relomy/factory_ops/blob/main/docs/adr/0001-standing-authorization-for-scheduled-requests.md) file work requests and spawn-growth issues, and its [heartbeat check](https://github.com/relomy/factory_ops/blob/main/README.md#scheduler-heartbeat) files an issue when the scheduler stops. An architecture review's [candidates](coordinator/explore.md#candidate-issues) are filed by the factory itself. |
| Git host               | GitHub ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md), [ADR 0013](adr/0013-github-app-installation-token-as-the-writer-identity.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Orchestrator           | Split. GitHub Actions is transport and display: the [forwarder](forwarder.md) dispatches the `factory_ops` [receiver](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md), which queues requests per repository. The coordinator holds admission, the lease, task identity, the cap of 3 runs per task and saved run state. The clock for scheduled requests is the `factory_ops` scheduler, in the operator's account.                                                                                                                                                           |
| Runner                 | One Mac, with two self-hosted Actions runners (`software-factory` and [`software-factory-b`](https://github.com/relomy/factory_ops/blob/main/docs/factory-ops-runner.md#second-product-runner)) running as the factory user ([ADR 0016](adr/0016-factory-runs-execute-as-the-factory-user.md)), and model work in Sandcastle sandboxes ([ADR 0002](adr/0002-sandcastle-is-the-execution-layer.md)). It is **not disposable**: saved run state, run repositories, leases, the model logins (the Codex home among them) and checkouts outlive a run.                                                      |
| Observability platform | No external platform is required: Actions run pages, the ended-run report and the `factory_ops` [status dashboard](https://github.com/relomy/factory_ops/blob/main/README.md#status-dashboard) show what happened. Langfuse Cloud Hobby is an [optional, partial view](coordinator/observations.md), and Explore is excluded from it.                                                                                                                                                                                                                                                                   |

The skill avoids "host" for the runner. This repository uses "host" for that machine and keeps doing so.

### Single-host risk

All of the factory's saved run state, its leases and its model logins live on one Mac, under one macOS account. If that machine is lost, the 3-run cap, task identity and unpublished work are lost with it. GitHub keeps the issues, pushed branches, pull requests and posted reports, but the coordinator does not rebuild run state from them: saved run state is the only authority ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)). [ADR 0016](adr/0016-factory-runs-execute-as-the-factory-user.md) moved runs to the factory user, which started with a fresh state directory.

The trigger to reopen this is in the [Status line of ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md): "Revisit if the factory gains another operator, another host, or a reason to run unattended work outside this account."

## Where to read next

| To change or learn                    | Read                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------- |
| Running and recovering                | [coordinator/README.md](../coordinator/README.md)                      |
| Setup and check commands              | [coordinator/target-repos.md](coordinator/target-repos.md)             |
| Phases, correction, ends, publication | [coordinator/run-lifecycle.md](coordinator/run-lifecycle.md)           |
| Mounts, guards, evidence              | [coordinator/sandbox-boundaries.md](coordinator/sandbox-boundaries.md) |
| Browser validation in review          | [coordinator/browser-validation.md](coordinator/browser-validation.md) |
| Explore                               | [coordinator/explore.md](coordinator/explore.md)                       |
| Writer identity                       | [coordinator/writer-identity.md](coordinator/writer-identity.md)       |
| A recorded decision                   | [docs/adr/](adr/)                                                      |
