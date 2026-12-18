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
  engine.ts: runTask -- one lease, one state file per task
        |   calls run-task-preparation.ts, saved-run-resume.ts, run-start.ts, drive-run.ts, phase-execution.ts, run-flow.ts, check-correction.ts, invalid-result-ending.ts, review-publication.ts
        |
 implementation -> checks -> hook gate -> publish draft PR -> review -> final checks -> ready PR
                                   ^  |                                         |
                                   |  +-- baseline re-run labels failures       |
                                   +------------ correction (shared budget of 2) <-+
        |
        v
end status + ended-run report + JSON summary + exit code
```

- The engine in `coordinator/engine.ts` owns policy: phase order, the shared correction budget (`MAX_CORRECTION_CYCLES`, defined in `coordinator/check-correction.ts` with the correction decision), attribution, the hook gate, the single-active-task lease, state persistence and the end status. [ADR 0002](adr/0002-sandcastle-is-the-execution-layer.md) records why Sandcastle executes and the factory decides.
- `runTask` keeps the lease, the state load and the cleanup. It calls `coordinator/run-task-preparation.ts` (the run modes it refuses to combine, and the execution config the run records), `coordinator/saved-run-resume.ts` (`resumeOrStartRun`: the saved run, resumed or started, with the retry archive in place), `coordinator/run-start.ts` (the facts of this invocation seeded into the loaded saved run), `coordinator/drive-run.ts` (the closures of one run, built where `runTask` used to define them, and the flow over them), `coordinator/run-flow.ts` (the main flow and the error finalization: implement, check, correct, publish, review, and how a failure ends the run) and `coordinator/phase-execution.ts` (one phase end to end: the history entry, the runner call, the saved result and the observation), `coordinator/check-correction.ts` (attribution, the correction cycle, the hook gate and the final checks), `coordinator/invalid-result-ending.ts` (the end of a run whose model result report was unusable: `failed`, a factory fault), `coordinator/transient-fault.ts` (the closed list of transient causes; `phase-execution.ts` retries a phase once for one) and `coordinator/review-publication.ts` (the draft pull request and the final review) where it used to define those steps.
- A new Sandcastle run first creates a run repository pinned to the starting commit. Every later phase, guard and sandbox uses it; the source repository gets no sandbox write grant ([sandbox-boundaries.md](coordinator/sandbox-boundaries.md#repositories-and-sandboxes); [ADR 0006](adr/0006-independent-run-repository-no-source-fallback.md)).
- Managed executions in the canonical state directory add and remove an `agent:in-progress` label on their [activity target](coordinator/issue-activity.md#entry-paths-and-the-activity-target) (the source issue, or for a Review the reviewed pull request), refuse admission while another record there is unresolved, and can be abandoned locally ([issue-activity.md](coordinator/issue-activity.md); [ADR 0007](adr/0007-canonical-only-activity-admission-refusal-and-local-abandonment.md)).
- `run --task` and `run --issue` start at implementation. `--review-pr` starts at checks on the pull request head. Without a `publication` option the engine runs review locally and ends without a pull request.
- Checks run `.factory.json` commands and attribute each failure against a baseline run on the starting commit. Only `introduced` failures and hook-gate rejections reach correction ([run-lifecycle.md](coordinator/run-lifecycle.md#check-attribution)).
- `docs/coordinator/run-ends.md` before adding or changing how a run ends: a status, reason kind, stop category, exit code or label.
- Statuses and reason kinds: `human-review`, `needs-human`, `checks-failed`, `failed` and the rest are in the glossary; the run outcome (`coordinator/run-outcome-read.ts`) maps them to exit codes, to the `failed`, `needsOperatorAction` and `awaitsHuman` facts and to retry eligibility.
- An implement run that ends `human-review` also saves a handoff tier (`handoff` in run state: tier, reasons, head), which the ended-run report shows and the review comment opens with. Publication saves the changed files and their head (`publishedChanges`), and `finish` (`coordinator/run-outcome.ts`) applies the rules in `coordinator/handoff-tier.ts`, with the repository's additions from `.factory.json` as saved in `executionConfig.handoff` ([target-repos.md](coordinator/target-repos.md#handoff-tier-rules)). The review comment is posted before `finish`, so it applies the same function to the same saved facts. A run that published nothing has no changed files, so it is `full-review`.

## Seams

The engine also accepts an optional host `observer` (`attempt`, `run`, `detail`, `flush`), defaulting to no observation. The Langfuse adapter and network-free recording transports use only closed lifecycle facts; delivery happens after execution settles. See [observations](coordinator/observations.md) for opt-in, privacy and bounds.

The engine reaches the outside world through injected seams, so the whole workflow runs in tests without a model, GitHub or Sandcastle.

| Seam                               | Production adapter                                                                                                                                        | Fake                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `phaseRunner.run(phase, context)`  | `SandcastlePhaseRunner` in `coordinator/sandcastle-runner.ts`                                                                                             | `FixturePhaseRunner` in `coordinator/fixture-runner.ts`, scripted outcomes keyed by head |
| `publication` (`{ git, tracker }`) | `createProductionPublication` in `coordinator/publication.ts`: a git publisher plus the `gh` tracker                                                      | tests pair `createGitPublisher` on a temporary git repository with a fake tracker        |
| `gh` command runner                | `createGhRunner` in `coordinator/gh/command-runner.ts`, which `createGhTracker` (`coordinator/gh/tracker.ts`) and the writers in `coordinator/gh.ts` call | tests inject a fake runner and never touch GitHub                                        |
| activity label tracker             | `createGhTracker`'s label operations in `coordinator/gh/issue-labels.ts`, used by `synchronizeActivity` in `coordinator/activity/synchronisation.ts`      | tests inject a fake tracker ([issue-activity.md](coordinator/issue-activity.md))         |

`CODING_STANDARDS.md` says a seam needs two adapters, and that unit tests use temporary git repositories and fixture runners at this seam. GitHub reads and writes happen host-side in the coordinator; the model sandbox never holds a GitHub credential. Writer identity (the GitHub App for every factory run, through the `factory_ops` receiver or `scripts/factory-as-user.sh`; the operator's credential or `gh` login only for attended runs outside the factory user) is defined in [writer-identity.md](coordinator/writer-identity.md).

### Publication adapter

The coordinator injects `{ git, tracker, base?, closes? }`. The base defaults to `main`. A closing reference such as `#8` or `owner/repo#8` links the source issue for closure on merge.

| Method                           | Request                                                                                                                      | Result                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `git.changedFiles`               | `{ startingCommit, commit, runRepository? }`                                                                                 | Changed files, with line counts    |
| `git.remoteBranchSha`            | `{ branch, runRepository?, recovery? }`                                                                                      | SHA or `null`                      |
| `git.publishBranch`              | `{ branch, commit, startingCommit, expectedRemoteSha?, requireAbsent?, runRepository?, setupCommands?, recovery?, onPush? }` | `{ branch, commit }`               |
| `tracker.findPullRequest`        | `{ branch, marker, recovery? }`                                                                                              | PR or `null`, searching all states |
| `tracker.createDraftPullRequest` | `{ branch, base, title, body }`                                                                                              | PR                                 |
| `tracker.updatePullRequest`      | `{ pullRequest, body }`                                                                                                      | The PR body is updated             |
| `tracker.postReviewComment`      | `{ pullRequest, marker, body }`                                                                                              | `{ id, bodyPresent? }`             |
| `tracker.markReady`              | `{ pullRequest }`                                                                                                            | PR with `draft: false`             |
| `tracker.markDraft`              | `{ pullRequest }`                                                                                                            | PR with `draft: true`              |

A PR carries `{ number, url, draft }`. Lookup may also return `state`, `head`, `baseBranch` and `crossRepository` for recovery checks. The tracker deduplicates review comments by marker. It confirms `bodyPresent` when it posts the requested body or finds that exact body already present. An ID alone gives the coordinator no body confirmation.

Publication reads the remote ref before pushing and verifies that it points to the intended commit afterward. Independent publication leases against the expected remote SHA or expected absence. A review update requires an existing branch and refuses an unexpected remote head.

The Git adapter awaits the optional, idempotent `onPush` callback after preflight and any separate hook validation and immediately before starting transport. This lets the coordinator persist that the outcome may be uncertain even if the command later fails. The coordinator also calls it when the remote already has the intended commit or the adapter returns successfully.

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
- Standards review ([ADR 0020](adr/0020-the-implement-reviews-standards-check-is-a-session-of-its-own.md)): the implement run's `review` phase first runs `coordinator/sandcastle-runner/standards-review-turn.ts`, a read-only prose session on the same sandbox with no result schema. Its final message goes to the review prompt as `{{standardsReview}}` and to the review comment as one collapsed section (`coordinator/standards-review-comment.ts`). Its commands stay out of the audit's command record (`reviewSessionCommands`); its usage counts with the phase. `--review-pr` starts none.
- Hook gate (`coordinator/hook-gate.ts`): re-runs the repository's `commit-msg` and `pre-commit` hooks, taken from the starting commit, over every model commit before a head is pushed or reviewed. A rejection is corrected within the shared budget ([run-lifecycle.md](coordinator/run-lifecycle.md#hook-gate)).
- Writer boundary: publication setup and the target pre-push hook run in a disposable Seatbelt validation repository. The host pushes the approved commit with the writer credential after validation succeeds ([ADR 0001](adr/0001-publication-setup-and-hook-run-host-side.md)).
- Request text (`coordinator/trusted-text.ts`, #883): only text written by a trusted author reaches a model. An author is trusted when GitHub's `author_association` is `OWNER` or `COLLABORATOR`, or when the author is the factory's own App (`<slug>[bot]`, whose comments carry association `NONE`). Every path that hands issue or pull request text to a model calls the one policy: the Implement issue read (`coordinator/issue-fetcher.ts`), Explore's issue, comments and linked issues (`coordinator/explore/investigation.ts`, `coordinator/explore/github.ts`) and Review's source issue, pull request and discussion (`coordinator/review-request.ts`, `coordinator/gh/discussion.ts`). An issue or pull request written by anyone else is refused with a failure naming its author, never run with its body dropped. Comments written by anyone else are dropped, and the run's error output reports their count and authors, never their text. All reads use the REST shape (`user.login`, `author_association`), because `gh issue view` and `gh pr view` return no association for the issue or pull request itself. Saved runs keep the text they were started with: a record saved before this guard was not filtered.
- Conversation lock (`coordinator/request-lock.ts`): once the request's author checks have passed (an untrusted author's request is refused before the lock; managed admission, which may still refuse the owner's own request, comes after it), the coordinator locks its issue conversation (an Implement or Explore run; a Review never locks its pull request, because GitHub refuses the App's own review comment on a locked pull request with HTTP 403) as the run's writer, so only collaborators can comment from then on. A run with `--no-writers` has no writer and does not lock; an attended run with a non-App writer (an explicit credential or the operator's `gh` login) locks with that identity; an App run locks with the App. The lock never expires and is not undone when the run ends. A conversation that is already locked is left alone. A refused lock (HTTP 403, 404, 410 or 422) is reported in the run's error output and does not stop the run or the App session; the guard above is what keeps the run safe. Likewise, Explore's linked-context read refused with HTTP 403, 404 or 410 (a pull request, since its token has no Pull requests read) marks that reference `inaccessible` and the run goes on; any other status, or a 403 elsewhere, still stops it. Locking needs the App's Issues write permission ([ci.md](ci.md)).
- Result contract: each model phase hands its provider (Claude or Codex) a result schema on every turn, so a turn ends in one schema-valid result; a turn with no usable result is resumed once, then ends by phase ([run-lifecycle.md](coordinator/run-lifecycle.md#continuation-after-a-missing-result)).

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
