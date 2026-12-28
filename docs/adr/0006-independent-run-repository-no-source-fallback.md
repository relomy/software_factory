# Independent run repository, no source fallback

Status: accepted 2026-11-14 (commit 2f63d4d, #110); amended for `prune --remove-checkouts` (#1562); revisit if Sandcastle can isolate refs and objects inside a shared repository. Updated for separate publication validation (#474). This repository ships no pre-push hook. See [Superseding decision 2026-11-24 (#437)](#superseding-decision-2026-11-24-437).

## Context

A Sandcastle worktree shares the source repository's `.git`: refs, objects, config, hooks and stash. The source-git guard ([ADR 0005](0005-source-git-guard-prevents-with-mounts-and-detects-with-snapshots.md)) only detects ref writes after the fact, and the operator's own T3 checkpoints land in the same common dir, so the guard has to tolerate some writes and cannot restore any.

Publication had the same coupling: importing the approved head into the source repository would mutate its refs and objects, and pushing from the source repository would run the pre-push hook against a different tree than the one published.

## Decision

- Every new Sandcastle run creates a run repository before the first phase: an independent clone pinned to the starting commit, with its own objects (no hardlinks or alternates), refs, config, hooks and stash. Implementation, checks, baselines, review, correction, the git guard, the hook gate and sandbox mounts all use it. The source repository gets no sandbox write grant.
- A run never falls back to the source repository. If the run repository's storage cannot be created, validated or reopened, the run reports the error and stops, and it retains the repository with its committed, dirty and untracked work. Recovery reopens the recorded run repository, never the source repository and never a guessed location.
- Publication validates the approved head in a fresh Sandcastle worktree in a separate temporary repository. The parent repository stays free of candidate Sandcastle configuration. Setup and any pre-push hook run in the validation sandbox. The coordinator then pushes the approved commit from the run repository with an explicit lease and hooks disabled. The run repository has no configured remote, and nothing is fetched back into the source repository. See [ADR 0001](0001-publication-setup-and-hook-run-host-side.md).
- Only new runs adopt this. A legacy run keeps its source-repository behavior for recovery; saved independent runs refuse legacy resume. Nothing is migrated or cleaned up automatically.

## Consequences

- A run costs one clone's disk and a setup pass in it. Retained run repositories are never deleted automatically, and the end-of-run cleanup never removes one. The operator cleans up by running `node coordinator/cli.ts prune`, which removes regenerable dependency directories and the matching cache, and the `agent-*` and `check-*` temp folders. Only `prune --remove-checkouts` (off by default; the owner approved this one exception, #1562) also removes a run's whole checkout, and only that of a successful run that ended more than 5 days ago and holds no work: clean, nothing unpublished, no stash, nothing in progress, no other repository or unreadable folder inside, and no other checkout borrowing its objects (see the coordinator README, "What is removed"). A run that did not succeed, a folder with no record, and every checkout the check cannot clear keep their repository and `.git`. When a published engine run or a successfully finished Explore run ends, its regenerable dependency output and its `cache/<task>` are removed (#1154, #1333). `prune` also removes them from a failed, checks-failed or needs-human run (a review or Explore run that did not finish successfully included), and the temp folders of a successful run, five days after the run ended (#1531). It holds a run that can still be resumed or recovered, and removes only git-ignored paths with nothing tracked beneath, so uncommitted work stays.
- The source repository is unchanged by a run, so a guard failure no longer means a damaged source. A fallback would silently reintroduce the shared-`.git` exposure, which is why none exists: a degraded run stops instead.
- Unsupported inputs are rejected before any model call: shallow repositories, submodules and LFS.
- Dirty and untracked source files and arbitrary local git configuration are not copied into a run.
- Reversing this means re-sharing `.git` with the source repository and redoing the guard, recovery and publication design that now assume independent storage.
- Detail: [sandbox-boundaries.md](../coordinator/sandbox-boundaries.md#repositories-and-sandboxes) and [run-lifecycle.md](../coordinator/run-lifecycle.md).

## Superseding decision 2026-11-24 (#437)

Target repositories that ship a pre-push hook have it run against the approved tree in the publication validation sandbox. This repository ships no pre-push hook. Its gate is CI plus the operator merging only on a green CI check (see [ADR 0001](0001-publication-setup-and-hook-run-host-side.md#superseding-decision-2026-11-24-437)).
