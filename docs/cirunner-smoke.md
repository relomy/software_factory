# Manual CI runner smoke

This workflow checks that a manually selected job reaches the dedicated
`cirunner` account, can create an isolated marker in its runner-owned temp
directory, and stops/reaps one disposable child while cleaning only that
run's fixture. A pre-existing fixture is reported and left untouched for
operator inspection. The `wait` mode is for cancellation cleanup; its job also
has a five-minute timeout.

It does not check out repository code, run the project CI or Seatbelt, prove
runner isolation, or validate fork/revision routing, required checks,
supersession, or independent main CI. Passing it is infrastructure evidence
only and does not satisfy #98 or authorize default-branch self-hosted CI.

## Operator procedure

From a trusted checkout with permission to dispatch workflows:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=success
gh run list --repo relomy/software_factory --workflow cirunner-smoke.yml --limit 1
gh run view RUN_ID --repo relomy/software_factory --log
```

Confirm the run used `software-factory-ci`, the job reports account `cirunner`,
the marker check passed, the direct child was stopped and reaped, and the
verified fixture was removed. The run output prints its fixture path.

Exercise cancellation separately:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=wait
gh run list --repo relomy/software_factory --workflow cirunner-smoke.yml --limit 1
# Wait until the job log reports the disposable child PID before cancelling.
gh run cancel RUN_ID --repo relomy/software_factory
gh run view RUN_ID --repo relomy/software_factory --log
```

Confirm GitHub reports the run cancelled and inspect the log for cleanup.
Independently verify the printed child process is gone and, as `cirunner`, the
printed fixture path is absent. A cancelled conclusion alone does not prove
cleanup. Run success mode again to check for leftover fixture state. If a
fixture remains, inspect it and its marker without deleting it automatically;
remove only state positively identified as disposable smoke state. Never
clean a parent directory or a path outside the printed runner temp fixture.
