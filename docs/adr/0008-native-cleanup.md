# 0008: Accept best-effort native cleanup

## Context

Sandcastle 0.14.0 closes the tracked process group, but a detached descendant can
survive. Its private session capture and deletion can race such a writer. The
original strong all-descendants termination and deletion-order guarantee has not
been demonstrated. The observed survivor did not establish prevalence or harm.

## Decision

Accept best-effort native process-group cleanup for both providers. A successful
close permits normal completion and lease release; it is not proof that every
descendant stopped or that session capture is a final consistent snapshot. Actual
close failures and timeouts remain sticky and retain exclusion, work and evidence.
Explore publication remains gated on cleanup. Personal sessions remain protected.
We accept the residual detached-child and session snapshot races without adding a
supervisor or stronger deletion-order guarantee.

### Amendment (2026-12-22): a sweep of leftover processes

Fixture servers started by reviews were found still running days after their runs ended ([#1332](https://github.com/relomy/software_factory/issues/1332)).
When a run of any type (implement, review, explore, update-branch) ends, after its sandboxes close, the coordinator
makes one best-effort sweep from the host (`coordinator/leftover-processes.ts`):

1. **Find.** A process is a leftover when it belongs to the coordinator's own user, its parent is PID 1, and its
   working directory (from `lsof -a -d cwd`, compared by real path on a path boundary) is inside one of the run's own
   folders: its runtime folder (`runStorageDirectory`) and every worktree the run created. The worktrees matter for
   update-branch, whose runners work from the shared checkout; the shared checkout itself is not one of the run's folders.
2. **Stop.** Each leftover and its descendants get SIGTERM, a short bounded wait, SIGKILL, then a check that they are
   gone, with the stop of `stopCarriers` (`coordinator/tagged-processes.ts`, which `stopTagged` uses for the review's base).
3. **Record.** What was stopped, and what could not be, goes to the run's private diagnostics
   (`<task>-leftover-processes-*.txt`).

The sweep runs after the close's own `CLEANUP_TIMEOUT_MS` window, so its time is outside that window. A sweep that
fails or runs out of time (20 seconds) is recorded and leaves the run's outcome, close and lease as they would be
without it. A successful close is still not proof that every descendant stopped.

Accepted misses, which stay within best-effort cleanup and get no code:

- a process that changed its working directory to somewhere outside the run's folders;
- a leftover whose parent is still alive when the run ends;
- a run whose coordinator crashed, so no sweep ran.

## Consequences

An escaped process can continue with its sandbox grants and interfere with later
work. Operators must inspect actual cleanup failures before manual recovery. This
decision revises the original acceptance criterion; it does not satisfy it.
