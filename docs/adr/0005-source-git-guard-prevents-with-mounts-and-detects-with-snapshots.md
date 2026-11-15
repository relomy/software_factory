# The source-git guard prevents with read-only mounts and detects with snapshots

Status: accepted 2026-11-10 (commit a54d1aa, #34); revisit if Sandcastle can deny writes to refs.

## Context

Sandcastle's native worktree shares the repository's `.git`. Sandcastle already denies writes to `config`, `hooks/` and `info/`, but a sandbox could still write refs, `HEAD`, `packed-refs` and `description`. Probed: a sandboxed `git update-ref refs/heads/main` moved the source repository's `main`, and one junk line in `packed-refs` broke every git command in the repository (#31).

Refs cannot be made read-only: the task branch ref lives in `refs/heads`, so the sandbox must be able to write that directory.

## Decision

`coordinator/source-git-guard.mjs` closes the gap in two layers that need no cooperation from the model.

- Prevention: `HEAD`, `packed-refs` and `description` are native read-only `mounts` on both the model and checks sandboxes (checks run model-authored test code). The task never writes them; its own `HEAD` is under `.git/worktrees/<name>/`. Only files that exist when the run opens are mounted, because Sandcastle rejects a mount whose host path is missing. Automatic gc is disabled in the sandboxes through git's environment config, because gc would repack refs behind the guard.
- Detection: the runner snapshots `git for-each-ref`, `HEAD` and the parsed `packed-refs` on the host before and after every model phase and the whole checks phase. Any difference other than the task branch ref ends the run `failed`, and nothing is restored. Changes under `refs/remotes/*` are informational and never fail the run, so a `git fetch` in a phase is allowed; `packed-refs` is compared as a parsed ref set so a fetch that rewrites it for remote refs passes.

## Consequences

- A repository without `packed-refs` gets no prevention for it (the model could create one); detection still covers it.
- Another branch or a tag can still be moved inside a phase. Detection fails the run afterwards and the operator repairs the repository; the guard never restores refs.
- Writes under `.git/worktrees/<name>/`, `objects` and `logs` are not compared.
- `coordinator/source-git-guard.test.mjs` covers snapshot and compare on throwaway repositories. `coordinator/source-git-seatbelt.test.mjs` (real Seatbelt) shows `git add`, `commit`, `status` and `log` working in the worktree, writes, removal and rename of the three files denied, and a forced `update-ref` of `main` reported.
- Details of what each layer records: [sandbox-boundaries.md](../coordinator/sandbox-boundaries.md#source-git-guard).
