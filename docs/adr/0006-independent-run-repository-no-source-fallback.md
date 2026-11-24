# Independent run repository, no source fallback

Status: accepted 2026-11-14 (commit 2f63d4d, #110); revisit if Sandcastle can isolate refs and objects inside a shared repository. Partly superseded 2026-11-24 (#437): this repository ships no pre-push hook; see [Superseding decision 2026-11-24 (#437)](#superseding-decision-2026-11-24-437).

## Context

A Sandcastle worktree shares the source repository's `.git`: refs, objects, config, hooks and stash. The source-git guard ([ADR 0005](0005-source-git-guard-prevents-with-mounts-and-detects-with-snapshots.md)) only detects ref writes after the fact, and the operator's own T3 checkpoints land in the same common dir, so the guard has to tolerate some writes and cannot restore any.

Publication had the same coupling: importing the approved head into the source repository would mutate its refs and objects, and pushing from the source repository would run the pre-push hook against a different tree than the one published.

## Decision

- Every new Sandcastle run creates a run repository before the first phase: an independent clone pinned to the starting commit, with its own objects (no hardlinks or alternates), refs, config, hooks and stash. Implementation, checks, baselines, review, correction, the git guard, the hook gate and sandbox mounts all use it. The source repository gets no sandbox write grant.
- A run never falls back to the source repository. If the run repository's storage cannot be created, validated or reopened, the run reports the error and stops, and it retains the repository with its committed, dirty and untracked work. Recovery reopens the recorded run repository, never the source repository and never a guessed location.
- Publication pushes from a fresh clean checkout of the approved head inside the run repository, so the pre-push hook tests the published tree (superseded for this repository, 2026-11-24: it ships none). The run repository has no remote; nothing is fetched back into the source repository. See [ADR 0001](0001-publication-setup-and-hook-run-host-side.md).
- Only new runs adopt this. A legacy run keeps its source-repository behavior for recovery; saved independent runs refuse legacy resume. Nothing is migrated or cleaned up automatically.

## Consequences

- A run costs one clone's disk and a setup pass in it. Retained run repositories are never deleted automatically; the operator cleans them up.
- The source repository is unchanged by a run, so a guard failure no longer means a damaged source. A fallback would silently reintroduce the shared-`.git` exposure, which is why none exists: a degraded run stops instead.
- Unsupported inputs are rejected before any model call: shallow repositories, submodules and LFS.
- Dirty and untracked source files and arbitrary local git configuration are not copied into a run.
- Reversing this means re-sharing `.git` with the source repository and redoing the guard, recovery and publication design that now assume independent storage.
- Detail: [sandbox-boundaries.md](../coordinator/sandbox-boundaries.md#repositories-and-sandboxes) and [run-lifecycle.md](../coordinator/run-lifecycle.md).

## Superseding decision 2026-11-24 (#437)

The publication checkout is still a fresh clean checkout of the approved head inside the run repository, so any pre-push hook a repository ships tests the published tree. This repository ships none: a push to it runs no repository hook, and the gate is CI plus the operator merging only on a green CI check (see [ADR 0001](0001-publication-setup-and-hook-run-host-side.md#superseding-decision-2026-11-24-437)). The independence of the run repository and the rest of this decision are unchanged.
