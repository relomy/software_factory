# CI

## Runner selection

`ci.yml` picks its runner from the repository variable `CI_RUNNER_MODE` (PR #130).

| `CI_RUNNER_MODE`              | Runner                                                                                     | Seatbelt tests |
| ----------------------------- | ------------------------------------------------------------------------------------------ | -------------- |
| unset, or any value but below | GitHub-hosted `ubuntu-latest`                                                              | skip           |
| `self-hosted`                 | Mac runner `software-factory-ci` (labels `self-hosted, macOS, ARM64, software-factory-ci`) | run            |

Switch to the Mac: `gh variable set CI_RUNNER_MODE --body self-hosted`.
Fall back to hosted: `gh variable delete CI_RUNNER_MODE`.

- The Mac runs as the shared `cirunner` account, which is not a security boundary. Run trusted code only.
- One runner serves every workflow, so CI queues behind other jobs.
- A run keeps the runner label it was queued with. After a switch, cancel runs queued before it.

### Precondition: fork code must not reach the Mac

Nothing in the workflows stops a fork PR from running on the Mac. The protection is repository settings: the repository is private and fork PR workflows are disabled (`run_workflows_from_fork_pull_requests: false`, checked 2026-11-11). If either changes, for example the repository goes public, set `CI_RUNNER_MODE` to `hosted` or delete it first.

## Workflows on the Mac runner

All four run on `software-factory-ci` as the `cirunner` account. Read the workflow file for the current pins, inputs and gates; this section states what each one proves and where its trust ends.

### Trusted manual product CI

Workflow: `.github/workflows/manual-product-ci.yml`. Dispatch **Trusted manual product CI** on `main` (the job refuses other refs). It checks out the product revision pinned as a literal SHA in the workflow, then runs the checks in a temporary workspace through `scripts/prepare-product-ci.sh`. It does not update `/Users/cirunner/ci-checkout`.

- Change the pin only through review.
- The product revision and its dependencies run as the persistent runner account. Dispatch only after reviewing that revision; this is not isolation for untrusted PR code.
- A success is product-check evidence. It is not routing or isolation acceptance, and the workflow publishes no PR statuses. The log reports test skips.
- The task deadline (ten minutes, `scripts/task-workspace.mjs`) and cancellation terminate the task's original process group. The workspace is removed only after that group exits; if it stays observable, the job fails and keeps the workspace for operator cleanup.
- Process groups are not a containment boundary: a descendant that starts a new session or group escapes cleanup, and a forced kill of the wrapper can leave processes or workspace state behind.

### Credential probe

Opt-in input `credential_probe` of the manual workflow (default false); `cancellation_hold=true` is a separate input for cancellation and cleanup evidence.

```sh
gh workflow run manual-product-ci.yml --repo relomy/software_factory --ref main -f credential_probe=true -f cancellation_hold=false
```

- Preparation records SHA-256 fingerprints and byte lengths of the transient checkout token and its Basic-auth encoding in a mode-0600 file inside the owned temporary workspace. Only the fingerprints and a random environment marker cross the token-free exec boundary. Normal workspace cleanup removes them.
- Before the product shell runs, the Node probe (`scripts/credential-probe.mjs`) inspects its own and its supervisor's launch environments with `/bin/ps -E -ww`. It requires the expected PID, parent, UID, script path, stable start identity and the marker, and compares fingerprints against every byte window of the output. Missing processes, unreadable environments or invalid proof fail closed. It emits only `supervisor pass/fail` and `product pass/fail`; either failure stops the product and fails the task.
- Scope: the supervisor and Node product launch environment at inspection time, for the exact token and encoding used in preparation. macOS can hide the environment of its protected system shell, so this does not cover direct shell inspection, later descendants, ancestor or runner credential isolation, filesystem secrecy or other encodings. A local fixture pass does not prove a live runner pass.
- Removal plan: after a successful live probe and separate cancellation acceptance, remove the input, capture block, launcher selection, probe module and fixtures in a reviewed PR. Keep the credential scrub and exec boundary.

### Runner smoke

Workflow: `.github/workflows/cirunner-smoke.yml`. It checks that a manually dispatched job reaches the `cirunner` account, creates an isolated marker in the runner temp directory, and stops and reaps one disposable child while removing only its own fixture. A pre-existing fixture is reported and left for inspection. The `wait` mode is for cancellation cleanup; the job has a five-minute timeout.

It does not check out repository code, run project CI or Seatbelt, prove runner isolation, or validate fork routing, required checks or supersession. Passing it is infrastructure evidence only; it does not authorize default-branch self-hosted CI.

Success run:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=success
gh run list --repo relomy/software_factory --workflow cirunner-smoke.yml --limit 1
gh run view RUN_ID --repo relomy/software_factory --log
```

Confirm the job reports account `cirunner`, the marker check passed, the child was stopped and reaped, and the verified fixture was removed (the log prints its path).

Cancellation run:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=wait
# Wait until the job log reports the disposable child PID, then cancel.
gh run cancel RUN_ID --repo relomy/software_factory
gh run view RUN_ID --repo relomy/software_factory --log
```

A cancelled conclusion alone does not prove cleanup. Confirm the printed child process is gone and, as `cirunner`, the printed fixture path is absent. Run success mode again to check for leftover fixture state. Inspect a remaining fixture without deleting it automatically; remove only state positively identified as disposable smoke state, never a parent directory or a path outside the printed fixture.

### Automatic smoke (disabled by design)

Workflow: `.github/workflows/automatic-product-smoke.yml`. Its selection job is gated by `if: ${{ false }}` and its allowlist (PR number and 40-character SHA) is invalid, so it never runs. Activation needs a reviewed change to both, selecting one open same-repository PR and its exact reviewed head. Revert that change after the bounded run to restore the disabled state.

- Mechanics: a completed `CI` run triggers selection. The selector checks the source run through the API, requires exactly one matching PR association (falling back to GitHub's commit-to-PR lookup when the run has none), and rechecks that the PR is open at the allowlisted head. A missing or ambiguous association fails closed. It deliberately does not require CI success, so a run whose hosted jobs failed early can still trigger it. A rerun or another completed CI run can trigger another smoke.
- The product job runs the reviewed head with the same temporary-workspace supervisor and independent cleanup verifier as manual CI. The control job has no status-write permission; the product job receives a read-only checkout token, scrubbed before product commands.
- Trusted PR code and dependencies run on the host. The scope is the exact reviewed SHA and the trusted writer population, not a claim that runner labels enforce workflow access: same-repository writers can request accessible runners independently of this workflow. Reassess if that trust changes. (Operator, 2026-11-11: Linux protected validation deferred for the Mac MVP.)
- Runner loss and descendants escaping the process group stay outside the demonstrated cleanup guarantee. The smoke is not equivalent to Linux protected validation.
