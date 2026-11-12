# CI runner selection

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

## Precondition: fork code must not reach the Mac

Nothing in the workflows stops a fork PR from running on the Mac. The protection is repository settings: the repository is private and fork PR workflows are disabled (`run_workflows_from_fork_pull_requests: false`, checked 2026-11-11). If either changes, for example the repository goes public, set `CI_RUNNER_MODE` to `hosted` or delete it first.
