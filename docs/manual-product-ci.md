# Trusted manual product CI

For optional launch-environment instrumentation, see the [live credential probe](live-credential-probe.md).

After this workflow is reviewed and merged, dispatch **Trusted manual product CI** on `main`. It runs the checks directly on the dedicated cirunner without a hosted selector. The checked-out product revision is the literal SHA in the workflow, currently PR #99's reviewed integration head `b41d6639d4beb216f43824e31f40cd9da4d8b5c0`. Review any change to that pin before merging it. The workflow does not update `/Users/cirunner/ci-checkout`.

The product revision and its dependencies execute as the persistent runner account. Dispatch only after reviewing that revision and accepting that trust; this is not isolation for untrusted PR code. The log reports test skips. A successful run is product-check evidence, not routing or isolation acceptance. Automatic PR execution remains disabled; this workflow does not publish PR statuses.

The ten-minute task deadline and cancellation terminate the task's original process group. The workspace is removed only after that group exits; if it remains observable after termination, the job fails and retains the workspace for operator cleanup. This requires trusted commands to keep their descendants in that group: a descendant that starts a new session or process group escapes this cleanup, and process groups are not a containment boundary. A forced termination of the wrapper itself can also leave processes or workspace state behind.
