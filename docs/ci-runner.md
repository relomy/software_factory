# CI runner operations

The PR/main `CI` workflow is an approval-aware request signal. **CI validation**
runs selection, formatting and tests from its trusted default-branch definition.
PR-controlled selector code and job conclusions have no authority over that
workflow. Its **Formatting and tests** job uses hosted Ubuntu or the dedicated
Mac. No hosted macOS option or automatic fallback exists.

Protected test execution currently supports Linux Bubblewrap only. Selecting the
Mac fails closed: nested Seatbelt would skip required real-sandbox tests. Keep
activation off until input isolation that preserves those tests is implemented
and accepted. See [execution attestation](fork-validation.md#execution-attestation)
for the exact revision, trusted dependency policy and remaining boundary.

## Default and activation

Set repository Actions variable `CI_RUNNER_MODE` to `hosted` or `self-hosted`;
unset means hosted. Invalid effective values fail on the Ubuntu selector before
queueing execution. The selector itself requires hosted capacity.

```sh
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body hosted
gh variable delete CI_RUNNER_MODE --repo relomy/software_factory
```

After #94 provisioning and all #98 live acceptance checks, the operator may set
`CI_SELF_HOSTED_ENABLED=true` and select self-hosted mode. Until then automatic
Mac requests fail closed, including main pushes. These are operator instructions,
not actions performed by this implementation:

```sh
gh variable set CI_SELF_HOSTED_ENABLED --repo relomy/software_factory --body true
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body self-hosted
```

Routing requires all labels: `self-hosted`, `macOS`, `software-factory-ci`.
The dedicated label must belong only to the cirunner registration. Labels do
not restrict who can request a runner. Before activation, enforce the
[workflow access boundary](fork-validation.md#activation-boundary-and-live-acceptance)
with a restricted runner group. Do not make a repository-level Mac available
to adversarial PR workflows in the absence of that enforcement.
See [machine provisioning](cirunner-setup.md).

After hosted minutes reset, switch back manually:

```sh
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body hosted
```

Settings affect new selections and need no commit. Queued runs keep assignments.
An offline Mac waits for GitHub's 24-hour queue expiry; execution has a 10-minute
limit. Billing preventing hosted request/control jobs from starting remains an
external blocker, not a reason to bypass checks.

## Manual execution

Use **CI validation > Run workflow**, selecting workflow branch **main**.
The `runner` input offers default/hosted/self-hosted and applies to one run.
The `branch` input names the repository branch to validate. The trusted request
job resolves that branch once to a full SHA; execution checks out that SHA.

```sh
gh workflow run ci-status.yml --repo relomy/software_factory --ref main --field branch=BRANCH --field runner=hosted
gh workflow run ci-status.yml --repo relomy/software_factory --ref main --field branch=BRANCH --field runner=self-hosted
```

Manual Mac runs permit controlled #98 acceptance before automatic activation,
after runner isolation and workflow access restrictions exist.
A dispatch of the control workflow from a non-main ref is excluded.
Manual routine dispatch does not publish the required PR status.
Forks use [explicit hosted revision-bound validation](fork-validation.md).

## Cancellation and isolation

The separate no-checkout cancellation controller handles PR updates/closure and
late-created request/validation runs. It maps trusted runs back to their source
request IDs, rechecks the PR after listing runs, and cancels only unfinished
obsolete PR work. Main pushes, manual dispatches and unrelated workflows remain
outside that scope. Trusted per-source-branch concurrency also supersedes runs.
The cancellation controller alone has job-local actions-write permissions.

Read-only execution checks out trusted control code separately from the target.
Its trusted process wrapper gives each command a private temporary directory
under RUNNER_TEMP/software-factory-ci, removes stale state in that namespace,
forwards interruption to the process group, escalates after one second and
cleans up remaining children/temp state on command exit. Checkout cleans task
state; no cleanup targets runner installation or operator/model homes.
Hard termination can defer temporary cleanup until the next command.

Require **CI validation**, not a job name. Read
[status wiring, trust limits and live acceptance](fork-validation.md).
No settings were changed; prior protection reads returned HTTP 403. #98 must
inspect actual merge settings and capture live routing/cancellation evidence.
#89 supersedes #36's hosted-macOS retention requirement without changing #36.
