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

GitHub references: [variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables),
[runner selection and dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax),
and [queue limits](https://docs.github.com/en/actions/reference/limits).
