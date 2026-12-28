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
- `runTask` in `coordinator/engine.ts` keeps the lease, the state load and the cleanup. The run's flow is in `coordinator/run-flow.ts`, one phase end to end in `coordinator/phase-execution.ts`, correction, the hook gate and the final checks in `coordinator/check-correction.ts`, and the draft pull request and final review in `coordinator/review-publication.ts`.
- A new Sandcastle run first creates a run repository pinned to the starting commit. Every later phase, guard and sandbox uses it; the source repository gets no sandbox write grant ([sandbox-boundaries.md](coordinator/sandbox-boundaries.md#repositories-and-sandboxes); [ADR 0006](adr/0006-independent-run-repository-no-source-fallback.md)).
- Managed executions in the canonical state directory add and remove an `agent:in-progress` label on their [activity target](coordinator/issue-activity.md#entry-paths-and-the-activity-target) (the source issue, or for a Review the reviewed pull request), refuse admission while another record of the same repository there is unresolved, and can be abandoned locally ([issue-activity.md](coordinator/issue-activity.md); [ADR 0007](adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md)).
- `run --task` and `run --issue` start at implementation. `--review-pr` starts at checks on the pull request head. Without a `publication` option the engine runs review locally and ends without a pull request.
- Checks run `.factory.json` commands and attribute each failure against a baseline run on the starting commit. Only `introduced` failures and hook-gate rejections reach correction ([run-lifecycle.md](coordinator/run-lifecycle.md#check-attribution)).
- Statuses and reason kinds: `human-review`, `needs-human`, `checks-failed`, `failed` and the rest are in the glossary; the run outcome (`coordinator/run-outcome-read.ts`) maps them to exit codes, to the `failed`, `needsOperatorAction` and `awaitsHuman` facts and to retry eligibility.
- An implement run that ends `human-review` also saves a handoff tier, which the ended-run report shows and the review comment opens with ([target-repos.md](coordinator/target-repos.md#handoff-tier-rules)).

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

A new implement run with writers reserves its task branch before any model phase ([Branch reservation](coordinator/run-lifecycle.md#branch-reservation)).

Publication reads the remote ref before pushing and verifies afterward that it points to the intended commit. Independent publication leases against the expected remote SHA or expected absence, and a review update requires an existing branch and refuses an unexpected remote head.

The coordinator records that a push's outcome may be uncertain before it starts the transport, and also when the remote already has the commit.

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
- Standards review: the implement run's review starts with a read-only session of its own ([ADR 0020](adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md); [Review gate](coordinator/run-lifecycle.md#review-gate)).
- Hook gate (`coordinator/hook-gate.ts`): re-runs the repository's `commit-msg` and `pre-commit` hooks, taken from the starting commit, over every model commit before a head is pushed or reviewed. A rejection is corrected within the shared budget ([run-lifecycle.md](coordinator/run-lifecycle.md#hook-gate)).
- Writer boundary: publication setup and the target pre-push hook run in a disposable Seatbelt validation repository. The host pushes the approved commit with the writer credential after validation succeeds ([ADR 0001](adr/0001-publication-setup-and-hook-run-host-side.md)).
- Trusted text (`coordinator/trusted-text.ts`, #883): a trusted author is one whose `author_association` is `OWNER` or `COLLABORATOR`, or the factory's own App. An issue or pull request written by anyone else is refused; comments by anyone else are dropped, and the run's error output reports their count, never their text. Every path that hands issue or pull request text to a model calls `coordinator/trusted-text.ts`.
- Conversation lock (`coordinator/request-lock.ts`): Implement and Explore lock the issue conversation as the run's writer; Review never locks, because GitHub refuses the App's own review comment on a locked pull request (HTTP 403). The lock comes only after the trusted-author checks pass. Implement locks before managed admission, which may still refuse the owner's own request; Explore passes managed admission first, then checks the author and locks before it reads the comments. A `--no-writers` run has no writer and does not lock; an attended run with a non-App writer locks with its own identity, and an App run locks with the App. A refused lock (HTTP 403, 404, 410 or 422) is reported in the run's error output and does not stop the run. Locking needs the App's Issues write permission ([forwarded-requests.md](forwarded-requests.md)).
- Result contract: each model phase but the two reviews hands its provider (Claude or Codex) a result schema on every turn, and a review's turns answer in `<factory-result>` blocks; a turn with no usable result is resumed once, then ends by phase ([run-lifecycle.md](coordinator/run-lifecycle.md#continuation-after-a-missing-result)).

## Where to read next

| To change or learn                                                                          | Read                                                                   |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Running and recovering                                                                      | [coordinator/README.md](../coordinator/README.md)                      |
| Setup and check commands                                                                    | [coordinator/target-repos.md](coordinator/target-repos.md)             |
| Phases, correction, ends, publication                                                       | [coordinator/run-lifecycle.md](coordinator/run-lifecycle.md)           |
| Adding or changing how a run ends: a status, reason kind, stop category, exit code or label | [coordinator/run-ends.md](coordinator/run-ends.md)                     |
| Mounts, guards, evidence                                                                    | [coordinator/sandbox-boundaries.md](coordinator/sandbox-boundaries.md) |
| Browser validation in review                                                                | [coordinator/browser-validation.md](coordinator/browser-validation.md) |
| Explore                                                                                     | [coordinator/explore.md](coordinator/explore.md)                       |
| Writer identity                                                                             | [coordinator/writer-identity.md](coordinator/writer-identity.md)       |
| A recorded decision                                                                         | [docs/adr/](adr/)                                                      |
