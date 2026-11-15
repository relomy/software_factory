# The host `/tmp` is mounted only on the checks sandbox

Status: accepted 2026-11-10 (commit 2d98a4d, #28); revisit when source repositories pass `TMPDIR` to their scrubbed children.

## Context

Each check command runs with a task-owned `TMPDIR`. A check child that scrubs its environment and runs from `/` never sees it, and Python's default temp search then probes only `/tmp`, `/var/tmp`, `/usr/tmp` and the current directory. Seatbelt denies all of them, so the child fails with `No usable temporary directory found`. This failed five check modules of a source repository on an unchanged commit.

The options, checked against Sandcastle `0.14.0`'s `seatbelt()` options (`env`, `mounts`):

- Keep `/tmp` denied and rely on `TMPDIR` alone: this is the failing state.
- Mount a task-scoped `/tmp` subpath: rejected. Python creates its probe file in `/tmp` itself, so a subpath does not satisfy the search (observed: the same `FileNotFoundError`).
- Remap the sandbox `/tmp` to a task-owned directory: not offered. Seatbelt mounts require `sandboxPath` to equal `hostPath`, and Sandcastle only overrides `TMPDIR`, which the scrubbed child ignores.
- Mount the host `/tmp` writable through the native `mounts` option: the only native mechanism that makes the default search work, with no Seatbelt profile of our own and no change to the source repository.

The host `/tmp` is shared state holding other processes' files and unix sockets. With the mount in the model sandbox, the model could list, read, write and delete all of it (probed).

## Decision

- Mount the host `/tmp` writable on the `checks` sandbox only. The `model` sandbox has no `/tmp` mount and gets `Operation not permitted` on `ls /tmp`. The two sandboxes are otherwise identical (same env, mounts, worktree and task `TMPDIR` handling). `coordinator/task-sandboxes.mjs` opens them from one task workspace, and `nativeSandboxOptions` in `coordinator/sandcastle-runner.mjs` adds the mount for the `checks` scope.
- Read-only readiness runs no checks and never mounts `/tmp`. Seatbelt resolves `/tmp` to `/private/tmp`; `/var/tmp` and `/usr/tmp` stay denied.
- The read-only `xcrun_db` cache mount stays on both sandboxes (see the second consequence).

## Consequences

- The exposure is narrowed, not removed: checks execute the repository's test code, which the model authors and edits, so model-authored test code still runs with host `/tmp` read and write. `/private/tmp` is not task-owned and the coordinator does not clean it; children remove their own temporary files.
- A second failure had a different cause. A service under test computed its build identity with `git` under a scrubbed `PATH`, which resolves to the `/usr/bin/git` xcrun shim. Under Seatbelt the shim could not create its cache file in the per-user Darwin temp directory and printed about 280 bytes of errors to stderr, which exceeded the service's 256-byte stderr limit. The fix is a native read-only mount of the host's already-populated `xcrun_db` file, which is narrower than mounting the Darwin temp directory (nothing there becomes writable). No mount is added when the file does not exist.
- The real fix belongs in the source repository: pass `TMPDIR` to scrubbed children, after which no host `/tmp` mount is needed. The factory cannot assume that change.
- `coordinator/check-temp-seatbelt.test.mjs` (real Seatbelt) runs a check child with a cleared environment that creates a temp file, and shows the model sandbox on the same worktree denied `/tmp`; `coordinator/sandcastle-runner.test.mjs` asserts the model sandbox options contain no `/tmp` mount.
