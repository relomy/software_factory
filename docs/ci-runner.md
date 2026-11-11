# CI runner operations

The `CI` workflow runs `format:check` and `npm test` in one job, **Formatting and
tests**, on hosted Ubuntu or the dedicated macOS CI runner. Ubuntu retains the
existing platform skips; real Seatbelt coverage requires macOS. There is no
hosted macOS option. A short hosted **Select CI runner** job validates configuration
before queueing execution. It needs no dependency installation or writer token.
This control job adds hosted billing overhead; combining formatting and tests
does not establish a whole-workflow minute saving.

## Change the default

In Settings > Secrets and variables > Actions > Variables, set the repository
variable `CI_RUNNER_MODE` to `hosted` or `self-hosted`. Deleting it selects hosted
Ubuntu. Other effective values fail visibly on the hosted control runner without
waiting for the Mac. Values are case-sensitive.

Equivalent CLI operations (require repository administration access):

```sh
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body hosted
gh variable delete CI_RUNNER_MODE --repo relomy/software_factory
```

After #98 live acceptance passes, enable automatic self-hosted routing and select
the Mac:

```sh
gh variable set CI_SELF_HOSTED_ENABLED --repo relomy/software_factory --body true
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body self-hosted
```

Keep `CI_SELF_HOSTED_ENABLED` unset until #98 completes. Automatic self-hosted
requests fail while it is unset, including main pushes. Setting the mode alone
does not bypass this gate. The label set is `self-hosted`, `macOS`, and
`software-factory-ci`; attach the last label only to the dedicated `cirunner`
registration, never to the existing model smoke runner. See the
[administrator handoff](cirunner-setup.md). No machine provisioning or variable
change is performed by this implementation.

After hosted minutes reset, return manually to Ubuntu:

```sh
gh variable set CI_RUNNER_MODE --repo relomy/software_factory --body hosted
```

These operations affect new selections and need no workflow commit. Already
queued runs keep their runner assignment. There is no reset schedule or automatic
hosted fallback. A selected offline Mac stays queued until GitHub's 24-hour expiry;
the execution deadline is 10 minutes. The control job itself needs hosted capacity
even when the execution job uses the Mac.

## Validate one revision manually

Actions > CI > Run workflow offers `default`, `hosted`, and `self-hosted` in the
`runner` input. `default` follows the variable; the other choices override it for
that run only. Manual self-hosted dispatch is available before activation for
controlled #98 acceptance, after the dedicated environment is ready.

```sh
gh workflow run ci.yml --repo relomy/software_factory --ref BRANCH --field runner=hosted
gh workflow run ci.yml --repo relomy/software_factory --ref BRANCH --field runner=self-hosted
```

Dispatch selects a branch or tag in this repository. It is not revision-bound fork
PR validation. Fork PRs run normally on Ubuntu in hosted mode, subject to GitHub's
approval controls. In self-hosted mode their automatic jobs are excluded before
allocating runners. They await the [explicit hosted path](fork-validation.md).
The required `CI validation` status stays absent until validation is requested;
the skipped automatic jobs do not create that status or satisfy it.

## Check migration and acceptance

PR and main triggers retain ordinary documentation-only filtering and existing
supersession concurrency. #96 adds close/merge cancellation. Main still receives
its own run. The old `Prettier check` and `Coordinator tests (...)` jobs are
replaced by `Formatting and tests`. For revision-bound fork validation, migrate
the required context to `CI validation` as described in the
[status wiring and acceptance handoff](fork-validation.md). Selection errors
still explicitly fail the ordinary test job on Ubuntu.

On 2026-11-11, read-only ruleset and main branch-protection API queries both
returned HTTP 403, stating that the private repository needs a plan upgrade for
those features. No settings were changed. Verify actual required-check wiring
and stale fork results during #98; no ruleset configuration is assumed here.

This implements #95's overlap with #36 once. Parent #89 supersedes #36's manual
hosted macOS retention proposal. #36 remains open and unchanged; hosted timings
and merge-setting verification remain live acceptance evidence, not measured
savings. Local subprocess tests exercise the selector's actual CLI/output
boundary, not YAML text. They do not establish Actions routing, queueing,
cancellation, credential isolation, or real CI Seatbelt execution. Those require
the controlled live runs in #98, after #94, #96, and #97 are ready. Automatic
self-hosted execution remains disabled pending that evidence.

## Obsolete PR runs and interrupted work (#96)

`Cancel obsolete PR CI` is a separate hosted Ubuntu control workflow. It receives
unfiltered `pull_request_target` synchronize/closed events, including documentation-only
updates and both kinds of closure. It also reconciles `CI` workflow-run requests
and starts (including reruns), so late-created PR runs are checked against current
PR state. It lists only
`ci.yml` PR runs, matches their PR number, and cancels unfinished runs when the
PR is closed or their revision is obsolete. Reading current PR state after listing
runs protects the latest revision from delayed events and handles reopened PRs.
Main pushes, manual dispatches, unrelated PRs, and the model smoke workflow are
outside its cancellation scope. The existing per-ref concurrency also cancels
superseded ordinary CI runs independently of this controller.

The controller has job-local `actions: write` and `pull-requests: read` permissions.
It uses a pinned GitHub Script action with an inline handler and **no checkout**,
PR shell interpolation, dependency installation, or PR-controlled code execution.
CI execution retains read-only permissions. Cancellation does not require the Mac
to accept a job, but does require hosted control-job capacity and GitHub's API.
The control workflow must be on the default branch for workflow-run events.
No setting changes or activation are performed here.

CI npm commands run through `scripts/run-ci.mjs`. Each command gets a private
temporary directory under `$RUNNER_TEMP/software-factory-ci/`; startup removes
stale state only in this reserved namespace. Interruption forwards termination
to the command's process group, escalating to kill after one second. Command exit
also kills leftover group members and removes its task temporary directory.
Hard termination or machine loss can defer removal until the next invocation.
Checkout's existing `clean: true` cleans task checkout state before reuse. Neither
mechanism targets runner installation, operator/model homes, or smoke workspaces.
The single-runner assumption is required for the shared temporary namespace.
The job's 10-minute execution deadline and GitHub's 24-hour offline queue expiry
are unchanged; there is no short queue timer or hosted fallback.

Local acceptance: fixture API tests execute the actual deployed handler, covering
queued/running selection, merged/unmerged closure, delayed events, main/unrelated
PR exclusion, and cancellation races/errors. Controlled subprocess tests cover
SIGINT, SIGTERM with forced escalation, child termination, failure exit status,
temporary cleanup and stale-state reuse while preserving neighboring data.
These tests do not establish real Actions cancellation or account isolation.

For #98, retain all of these live checks as **incomplete** until evidence exists:

- Queue PR CI with the dedicated Mac offline; synchronize with a documentation-only
  revision, then close another PR without merging. Confirm old queued runs cancel
  without the Mac accepting a job.
- With the dedicated Mac online, interrupt a controlled long-running child fixture
  by supersession and by closure. Confirm the fixture and descendants terminate,
  checkout/temp state is clean on reuse, and an unrelated PR continues.
- Merge a controlled PR with queued/running CI. Confirm PR work cancels while the
  independent `push` run for the resulting main commit continues and validates it.
- Check PR association in actual workflow-run API responses (including forks),
  late-created requests, current-revision protection, and control-job permissions.
  Record run/check outcomes without credentials or private host identifiers.

Keep automatic self-hosted routing gated until #94 account verification, #97 fork
validation, and these #98 checks pass. The next implementer should preserve the
model smoke workflow and verify Actions behavior rather than infer it from local
fixtures. GitHub documents the [cancellation sequence](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation)
and the [workflow runs API](https://docs.github.com/en/rest/actions/workflow-runs).

GitHub references: [variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables),
[runner selection and dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax),
and [queue limits](https://docs.github.com/en/actions/reference/limits).
