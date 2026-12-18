# CI

## Automatic CI

The CI workflow checks formatting, Oxlint and repo-relative Markdown paths on pull requests and pushes to `main`. Docs-only pull requests run the full `test` job, including the documentation-path check and issue-reference check.

**Drafts are skipped.** The `test` job has `if: github.event_name != 'pull_request' || !github.event.pull_request.draft`. For a non-draft pull request CI runs on `opened`, `synchronize`, `reopened` and `edited`, and on `ready_for_review`; a draft gets none of them. Pushes to `main` and manual dispatches are unaffected. The reason: a factory run opens a draft pull request while it still runs its own review and final checks (`npm test`) on the same Mac, and a CI run started by that draft is a second full suite on the same 12 cores. The factory has already run its checks on that commit, so CI adds value when the pull request is ready for review. A pull request the review gate holds as a draft gets CI when the operator marks it ready. A job skipped by `if:` reports as skipped, which satisfies a required check, so a draft does not block on one. CI is still the gate: the operator merges only on a green check, which a draft never has until it is marked ready.

**Rule: new CI checks are steps in the existing `ci.yml` job, not new jobs.** Each job repeats checkout, pnpm and install, so a small check does not earn its own. The one exception is the macOS `seatbelt` job in its own workflow, `macos-seatbelt.yml` ([below](#macos-seatbelt-job)), which needs a different operating system and is advisory. `scripts/workflow-runner.test.ts` enforces the rule by pinning the inventory of workflow files and job ids (`WORKFLOW_INVENTORY`); changing the inventory needs the operator's approval in the PR.

The first step after checkout and `setup-node` in the `test` job checks issue references in the pull request body (`scripts/pr-issue-references.mjs`). It needs only Node, not installed dependencies, so a bad body fails in about a second instead of after the format, lint and test steps. It runs on `pull_request` events (`if: always()`). Because later steps have the default `success()` condition, a failing body check skips the format, lint and test steps; fix the body and re-run the job. It fetches the pull request's current body from the REST API, not from the event payload, so editing the body and re-running the job checks the new text. The job's `permissions` are `contents`, `issues` and `pull-requests`, all `read`: the step reads the body and looks up each referenced issue. It checks `#N` references only; the `GH-N` form is not checked. The rule is `coordinator/issue-references.ts`, shared with the coordinator: before it opens or updates a pull request, publication repairs a body that breaks the rule (one marker per reference, `Refs ` before a bare `#N`) in every served repository, so a factory pull request does not fail this step on its own text. Each repair is a warning in the run report ([run-lifecycle.md](coordinator/run-lifecycle.md)). The CI check stays for pull requests opened by hand.

One accepted gap:

- A draft is skipped, so a bad body on a draft is reported only when the pull request is marked ready.

CI runs lint, the scripts typecheck (`npm run typecheck`), the dependency boundary check (`npm run boundaries`; [local-checks.md](local-checks.md#dependency-boundaries)), the documentation-path check and `npm run test:unit` as steps in the existing job. Locally, `npm test` runs those same checks. The hosted Linux job skips the Seatbelt tests; the [macOS job](#macos-seatbelt-job) runs them. The output of the `npm run test:unit` step ends with one spawn total line, `spawns: <n> from <m> files` ([Spawn counts](TESTING.md#spawn-counts)); it is informational, cannot fail the step, and is read from main's CI output by a scheduled job outside this repository. The step after it uploads the per-file counts (`spawn-counts.json`, written in the working directory) as the `spawn-counts` workflow artifact, so that job can name the files that grew; it runs after a failed test step too, and warns instead of failing when the file is missing. There is no pre-push hook (#437): CI runs the full suite and is the gate for a push to this repository, from the factory or a human, and the operator merges only on a green CI check (decided 2026-11-24; branch protection is unavailable on this repository's plan). Run the tests for what you touched before pushing, and `npm test` when unsure. `npm run acceptance` runs formatting, `npm test` and independent acceptance. Independent acceptance also verifies, in a disposable repository, that publication honours a pre-push hook it supplies in the approved tree.

Two diagnostic steps bracket `npm run test:unit`: "Record host load before the tests" and "Record host load after the tests" print the UTC time and `uptime` (the 1, 5 and 15 minute load averages). The runner is a shared Mac whose load varies, and nothing yet shows whether slow test steps come from other work on it. Read the two lines in the job log and join them to the step's duration to see whether slow runs start on a loaded host. The steps are diagnostics only: each has `continue-on-error: true` and its commands end in `|| true`, so they cannot fail the job, and the after step has `if: always()` so a failed, timed-out or cancelled test step still logs its load. They are steps, not a job, per the rule above.

The last step runs `npm run test:mutation-tool` only when the change touches `scripts/mutation*`, the Stryker configuration or Stryker's entries in a lockfile (`scripts/ci-mutation-tool-trigger.ts` decides, and runs the tests when it cannot compare the base); those tests are not in `npm run test:unit` ([where they run](mutation-testing.md#where-the-tools-tests-run)).

The doc index in [README.md](../README.md) says which doc covers which topic.

### pnpm in CI

`ci.yml` and `mutation.yml` both install the pin ([the pnpm pin](../coordinator/README.md#the-pnpm-pin) states it) with `pnpm/action-setup` (full-SHA pinned, reading `packageManager` from the root `package.json`) before `setup-node`, on the hosted Linux and macOS runners alike, so a bump needs no CI host action. The action bootstraps itself with npm and then switches to the pin, so corepack is never involved. The "Report the pnpm in use" step in `ci.yml` is a permanent diagnostic: it prints `command -v pnpm`, `pnpm --version` and whether corepack is on `PATH`; read it first when a CI install fails on a version.

- `setup-node` caches with `cache: pnpm` keyed on `pnpm-lock.yaml` and `coordinator/pnpm-lock.yaml`. It needs the action first, since it asks pnpm for its store path. A hosted-runner cache restore is not recorded yet; check the first hosted run's log. `mutation.yml` installs the root project only, so it keys the cache on `pnpm-lock.yaml` alone.
- Both projects install with `pnpm install --frozen-lockfile --ignore-scripts`. No install script is needed, because Sandcastle's native `machServices` option replaced the local patch ([ADR 0014](adr/0014-native-mach-grant-on-sandcastle-0-18.md)). The real-browser tests also need [provisioned browser tooling](coordinator/browser-validation.md#provisioning) and a Dashboard checkout, which CI does not have, so they skip on every CI runner.
- The receiver in `factory_ops` runs `npm run setup` on its own host without the action, so it uses the host's standalone pnpm and needs the pin installed on the runner account (host check and bump: [the pnpm pin](../coordinator/README.md#the-pnpm-pin)).

### PR issue references

Editing a pull request body does not re-run the `test` job, so the check sees the new text only at the next push or a manual re-run. Check a draft body before `gh pr create` so the check does not fail after CI has started:

```sh
GITHUB_REPOSITORY=relomy/software_factory GITHUB_TOKEN="$(gh auth token)" \
  node scripts/pr-issue-references.mjs --body-file draft.md
```

`--body-file -` reads stdin. It exits non-zero and names each unmarked `#N`; a clean body exits 0. Only an unmarked `#N` needs the API (to tell a pull request from an issue), so `GITHUB_REPOSITORY` and `GITHUB_TOKEN` matter only then. Without `GITHUB_TOKEN`, a private repository answers 404 (or 401/403) for its own issues, so the error says the token is unset and gives the command above with `--body-file <path>`; with a token, a 404 keeps the plain "GitHub returned 404" message, which means the issue may not exist or `#N` is not an issue reference. The command never prints the token.

#### Claude Code hook

A `PreToolUse` hook in the committed `.claude/settings.json` runs `scripts/pr-reference-hook.ts` before each Bash command in a Claude Code session in this repository (worktrees included; `${CLAUDE_PROJECT_DIR}` is the session's project root). It applies the same rule as the CI step, through `scripts/pr-issue-references.mjs`, to:

- `gh pr create` and `gh pr edit` with `--body`/`-b` or `--body-file`/`-F` (a path, or `-` with a here-document): the body on the command line. Commands inside `&&`, `;`, `|` and `cd dir && ...` chains are found; so is the `--body "$(cat <<'EOF' ... EOF)"` form.
- `gh pr merge <number|url|branch>` (or no argument, for the current branch): the pull request's current body, read with `gh pr view`. This is the check that closes the gap above, because merging is when `Fixes #N` closes issues.

On an unmarked `#N` the hook exits 2, which blocks the command, and its stderr names each `#N`. Fix the body, then run the command again.

It allows the command, saying nothing, when the body has no unmarked `#N` or the command is not one of these. Accepted gaps:

- A command with no body flag (`gh pr create --fill`, `gh pr edit --title`) has no body to check, so it is allowed. A merge always has one, so it is always checked.
- When the check cannot run, the hook fails open: it allows the command with a stderr warning. This covers `gh auth token` or the API failing, an unreadable `--body-file`, and a body the shell expands (`--body "$BODY"`, `$(...)`, piped stdin), which the hook does not run. A broken hook or an outage should not stop all PR work, and the CI step still checks the body on each push.
- Only Claude Code sessions in this repository are covered. Codex agents, a terminal `gh`, a nested shell (`bash -c "gh pr ..."`) and the GitHub web UI are not; the CI step is the check that applies to everyone, at open and on each push.

## Runners

Every workflow job runs on a GitHub-hosted runner. No workflow reads the retired `CI_RUNNER_MODE` variable or names a self-hosted label, and no self-hosted runner is registered to this repository. `scripts/workflow-runner.test.ts` fails any `runs-on` that is not `ubuntu-latest` or `macos-latest`, and any workflow text naming a self-hosted label or `CI_RUNNER_MODE`. The one dynamic value is the [forwarder](#forwarder)'s `FACTORY_FORWARDER_RUNS_ON` expression, which names no label itself.

| Job                      | Workflow             | Runner          | Seatbelt tests |
| ------------------------ | -------------------- | --------------- | -------------- |
| `test`                   | `ci.yml`             | `ubuntu-latest` | skip           |
| `seatbelt`               | `macos-seatbelt.yml` | `macos-latest`  | run            |
| `mutation` (manual only) | `mutation.yml`       | `ubuntu-latest` | skip           |

### macOS Seatbelt job

The `seatbelt` job in `macos-seatbelt.yml` runs the whole unit suite (`npm run test:unit`) on a hosted macOS runner, because the Seatbelt tests, including the browser Seatbelt tests when browser tooling is present, need macOS and run only there. Hosted Linux skips them. The job:

- selects the Command Line Tools first (`sudo xcode-select -s /Library/Developer/CommandLineTools`), because the tests resolve git through them (`resolveCommandLineToolsGit`) and a different `xcode-select` target makes that check skip or fail. The hosted image selects Xcode and has Xcode's git, so the job also runs `xcrun --kill-cache` and sets `DEVELOPER_DIR` to the Command Line Tools for the whole job. The Seatbelt sandbox cannot read Xcode, so a git that a test puts on the sandbox's `PATH` must find its own files inside the Command Line Tools ([how the unit runner links it](TESTING.md#unit-runner)).
- installs the pnpm pin with `pnpm/action-setup`, then Node 24 and both projects, as the `test` job does;
- sets `FACTORY_LIST_SKIPS=1`, which makes the test reporter print one `skipped: <file> — <test>: <reason>` line per skipped test before the totals line (`scripts/test-summary-reporter.ts`; a skip with no reason prints `no reason given`) and one `ran: <file>: <count>` line per file with executed tests. `testWithSeatbelt` skips with the reason `not macOS` or `sandbox-exec unavailable`; node attributes such a skip to `coordinator/test-capabilities.ts`, not the calling test file. The reporter reads the flag only when it is exactly `1`;
- tees the test output to `seatbelt-test.log`, then runs the gate step (below).

The job earns its place only while it executes the Seatbelt tests, and its last step enforces that (#907's gate). The step `Fail unless the Seatbelt tests executed` reads `seatbelt-test.log` and fails the job when:

- any `skipped:` line names a file whose path does not contain `browser`. The expected skips are the browser tests, which need [provisioned browser tooling](coordinator/browser-validation.md#provisioning) that CI does not have. Any other skip, in particular a `testWithSeatbelt` skip or the Command Line Tools git check, means the job no longer proves Seatbelt;
- a non-browser test file that mentions `testWithSeatbelt`, `sandboxExecAvailable` or `SeatbeltSkipReason`, or is named `*seatbelt*.test.*`, has no `ran:` line, so nothing in it executed. No such file at all also fails.

A failing gate is a report, not a retry: read the printed lines. ### Advisory, not gating

`CI` (`ci.yml`, Linux) is the merge gate, and it is the only check that gates a pull request. The macOS Seatbelt workflow is advisory and does not run on pull requests: it runs nightly (`17 7 * * *`) and by manual dispatch only, not on pushes, with a 20-minute job limit. It is not a required check, because hosted macOS arm64 capacity is limited: runs were not acquired, or queued for 27 minutes, on 2026-12-16, and a pull request check that may never start is noise. A Seatbelt regression therefore surfaces after the merge, on main, within a day (the next nightly run) instead of within minutes. The test step sets `FACTORY_UNIT_SUITE_TIMEOUT_MS=750000` (12.5 minutes), because the hosted macOS runner sometimes exceeds the runner's 450-second default for a small host ([unit runner](TESTING.md#unit-runner)). GitHub emails the workflow's last actor, or the owner for a scheduled run, when a scheduled run fails.

Review rule (#1115): after two weeks or 20 macOS runs (main pushes, nightly and manual dispatch; there are no pull request runs), whichever comes first, count infrastructure failures (not acquired, queued longer than 15 minutes, timed out, cancelled) apart from test failures. If infrastructure failures exceed about 1 in 10 runs, reconsider keeping the job.

The browser Seatbelt tests run under `npm test` on a developer Mac with browser tooling provisioned, not in CI.

### Hosted drift

A hosted runner has no git identity, and its temporary directory, `xcrun` and CPU count differ from a developer Mac. The unit runner supplies its own git identity and isolated `HOME` and `TMPDIR` (docs/TESTING.md), so the suite does not rely on the host. A hosted Linux run takes about 5 to 6 minutes on 2 CPUs against the 10-minute job limit: if a run nears 8 minutes, profile the slowest files before raising anything.

### Precondition: fork code must not reach a self-hosted runner

No self-hosted runner is registered to this repository and no workflow names one, so fork pull request code runs only on GitHub-hosted runners. Registering a self-hosted runner here, or any workflow naming one, breaks that precondition and the repository's public status. The protection is that the registry is empty (`gh api repos/relomy/software_factory/actions/runners` returns none) and the test above.

## Pipelines in workflow steps

A `run:` step without an explicit `shell:` runs as `bash -e`, without `pipefail`: in `cmd | tee log`, a failing `cmd` leaves the step green. Any pipeline whose command's exit status matters must preserve it, either with `shell: bash` (which adds `-o pipefail`; set it under `defaults.run` for the whole workflow) or by handling the status explicitly (for example `"${PIPESTATUS[0]}"`). `|| true` is only for output that is genuinely optional.

## Factory requests

The receiver is not in this repository. The Factory dispatch workflow, `factory.yml`, and the self-hosted product runner live in the private `relomy/factory_ops` ([its doc](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)). This repository only forwards: a request label on an issue or pull request here runs the [forwarder](#forwarder), `.github/workflows/factory-dispatch.yml`, which dispatches the receiver like any served repository's forwarder ([Forwarded requests](#forwarded-requests)). The receiver then fast-forwards the factory user's checkout of this repository (`scripts/factory-checkout-refresh.ts`) and runs the coordinator from it, so this repository keeps the code the receiver runs (`scripts/forwarded-request.ts`, `scripts/factory-checkout-refresh.ts`, `coordinator/`) but no workflow that runs on the Mac. `factory.yml` in `relomy/factory_ops` runs these from the fast-forwarded checkout, so they are an external interface that `scripts/receiver-interface.test.ts` pins: `scripts/factory-checkout-refresh.ts`, `scripts/forwarded-request.ts`, `scripts/coordinator-command.ts`, `scripts/auto-review.ts` and `npm run setup`. To remove one, stop the workflow calling it, merge that, then delete it here and drop it from the test's list. To rename one, add the new path to the list beside the old one, switch `factory_ops` to the new path, then remove the old path and drop it from the list. What `scripts/coordinator-command.ts` spawns is internal and may be renamed together with its reference. `scripts/coordinator-command.ts` takes no arguments and builds and spawns the coordinator command of an `OPERATION` (implement, explore or review) from the environment (`NUMBER`, `FORWARDED_CHECKOUT`, `APP_KEY_FILE`, `APP_CLIENT_ID`, `APP_SLUG`, `CLAUDE_TOKEN_FILE`, optional `LANGFUSE_ENV_FILE`). `scripts/auto-review.ts` runs `plan` (reads `IMPLEMENT_RECORD`, writes `pr=<n>` to `$GITHUB_OUTPUT`, and plans nothing, with an empty `pr=` and no ledger row, when the record's `status` is `needs-human`: the run needs the owner), `start` and `record` (`TARGET_REPO`, `REVIEW_PR`, `REVIEW_OUTCOME`, `REVIEW_RECORD`) against an append-only JSONL ledger on the factory host, `~/.local/share/software-factory/auto-review/reviews.jsonl` or `$AUTO_REVIEW_LEDGER`.

No workflow here names a self-hosted runner; the forwarder's `FACTORY_FORWARDER_RUNS_ON` is the only runner variable and is unset here ([Runners](#runners)). The old in-repository receiver, the trusted manual product CI workflow and the runner smoke workflow are deleted ([#904](https://github.com/relomy/software_factory/issues/904)); the receiver's inputs, runner, account, queueing, deadline and variables are documented in `factory_ops`. The outcome of a request is visible in Actions ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)). The workflows are transport and display: the coordinator still owns admission, the lease, cleanup, publication and reporting.

Manual runs from the operator's shell go through the [factory-user wrapper](../coordinator/README.md#run-as-the-factory-user).

### Forwarded requests

A served repository, this one included, forwards a request label by calling the receiver: the
Factory dispatch workflow, `factory.yml`, in `relomy/factory_ops`
([its doc](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)).
Every
served repository may forward every operation: `implement` and `explore` with the label on an issue, `review` with the label on a pull
request, each as `agent:<operation>`. A served repository is one the
`relomy-factory` App is installed on whose default branch holds a valid
`.factory.json`
([ADR 0015](adr/0015-served-repositories-are-opted-in-by-app-installation-and-factory-json.md)).
There is no list of repositories or operations: a repository opts in by
installing the App and committing `.factory.json`, and opts out by removing its
`.factory.json`.

The receiver's "Validate the request" step checks only the request's shape, and
that its `FACTORY_CLAUDE_TOKEN_FILE` variable is set. The receiver then
fast-forwards the factory user's `software_factory` checkout
(`scripts/factory-checkout-refresh.ts`) and runs all code from it. There, the
"Prepare the forwarded request" step (`scripts/forwarded-request.ts`) refuses a
`target_repo` that is not a well-formed `<owner>/<repo>` or an unknown
operation. It takes the App settings
from the `FACTORY_APP_*` repository variables, as the coordinator step does.
Whether the repository is served is decided by checks the receiver already
makes, both before any GitHub write: the writer's App token mint fails where
the App is not installed, and the fetched default branch's `.factory.json` is
read and validated. A refused request fails the step and the run, with a
one-line reason in the step summary, for example
`relomy-factory is not installed on relomy/x` or
`relomy/x has no valid .factory.json at <sha>: file is missing`. It posts no
comment and changes no label; GitHub's failed-run email is the notification. If
the fetch of the source's `main` fails, the error says the writer token may lack
access to the repository, without printing the token.

Each served repository has one source checkout on the runner, at the standard
path `~/.local/share/software-factory/checkouts/<owner>/<repo>`, derived from the
runner's home directory and the repository name. There is no variable for it,
and nothing to provision by hand. On the first request the receiver creates it
as an empty `main` whose only remote is the canonical origin
`https://github.com/<owner>/<repo>.git`, with no network call and no credential.
The writer's fetch then fills it and fast-forwards `main`, as on every later
request. A later request refuses a checkout that is not clean, not on `main`, or
whose origin fetch or push URL is anything but the canonical one. Runs still copy
from this checkout into their own run repository. Checkouts made by hand before
the standard path existed are no longer read; they and the repository variables
that named them can be deleted. The step outputs the checkout's path to the
coordinator step.

The sender calls `workflow_dispatch` with `ref: main` and these string inputs,
and no others:

| Input            | Required | Value                                                                                                       |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `target_repo`    | yes      | The served repository, `<owner>/<repo>`                                                                     |
| `operation`      | yes      | `implement`, `explore` or `review`                                                                          |
| `number`         | yes      | The issue number, or for `review` the pull request number, in `target_repo`                                 |
| `label_event_id` | no       | The ID of the `labeled` [issue event](https://docs.github.com/en/rest/issues/events) for exactly that label |

The receiver's job runs only on `refs/heads/main`, and only when `github.actor`
equals `github.repository_owner`, the owner of `relomy/factory_ops`
([`factory.yml` line 42](https://github.com/relomy/factory_ops/blob/80b19a5019ba164e1789a051cede23dbb9abaedc/.github/workflows/factory.yml#L42));
otherwise GitHub skips it. The latest addition or removal of the request label
must also be an addition by `relomy`.
The receiver verifies that the App exchange returned a token for exactly the
source repository and uses that token to consume the label. The receiver
confirms the target is open and is the kind its operation takes: an issue for
`implement` and `explore`, a pull request for `review`. For `review` it also
requires GitHub to report `target_repo` as both the head and base repository, so
a fork or deleted head repository is refused. It checks all of this again
immediately before consuming the label. A request that fails these checks starts
nothing and keeps its label; the job succeeds and its summary says so. The
receiver reads no saved state and never checks out pull request code: it only
fast-forwards the standard checkout's `main`. The coordinator applies its own
[Review eligibility rules](../coordinator/README.md#review-a-factory-pull-request).
A forwarded Review is a workflow dispatch, so a coordinator refusal fails the
job. Forwarded requests queue in the receiver's `factory` concurrency group and
take the normal coordinator lease.

When a receiver GitHub call fails, the "Prepare the forwarded request" error
names the call (`read issue`, `read pull request`, `read label events` or
`delete label`, or the App stage `installation lookup`, `token
exchange` or `bot lookup`), its HTTP status and GitHub's request ID
(`x-github-request-id`) when GitHub returned one, for example `HTTP status 403;
gh read pull request; request-id=<id>`. Quote the request ID to GitHub Support
to find the request. An HTTP 403 also names the request line and GitHub's own
`message` and `documentation_url`, scrubbed and capped
([writer identity](coordinator/writer-identity.md)). No token, header or other
part of the response body is printed, and no further GitHub call is made.

The Dashboard sender is the [forwarder](#forwarder).

The receiver creates Dashboard's standard checkout on its first request and
fetches and fast-forwards it before consuming the label. Configure the runner
with Dashboard's Node toolchain.

Install `relomy-factory` on Dashboard. Its forwarded requests use the same App
configuration as DK Results, below, under the
[unattended writer rules](coordinator/writer-identity.md). Add
`relomy-factory[bot]` to the allowed actors of each source repository's
Actions policy for its forwarding workflow, so an App-written activity label
leaves a skipped dispatch run. The App requests permissions per operation:

| Operation   | What needs write access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `implement` | Contents: push the branch. Pull requests: the pull request. Issues: labels, reports and locking the issue's conversation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `explore`   | Issues: labels, the report, locking the issue's conversation and, for an architecture review, creating its candidate issues and closing the review issue. It needs only Contents read                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `refresh`   | Nothing: Contents read only, to fetch the factory user's `software_factory` checkout before `scripts/factory-as-user.sh` or the receiver runs a command                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `review`    | Contents: push fixes to the pull request branch. Pull requests: the request label, comments, body, ready state, activity labels on the reviewed pull request (`agent:needs-attention` included), and one `COMMENT` review holding the inline finding comments (the same Pull requests write permission; a refusal shows as one line in the verdict and never changes the run's end). A review does not lock the pull request, since GitHub refuses the App's comment on a locked one. Issues: still requested (the permission set is shared with `implement`), but not needed for the reviewed pull request's labels or comments |

The App has no Workflows permission, so GitHub rejects a pushed fix that edits
a source repository's workflow files. The Dashboard workflow uses a separate fine-grained
owner credential with Actions write access to `relomy/factory_ops`. GitHub
grants that permission at the repository level, including manual dispatch. Keep
it in a Dashboard Actions secret. The App key stays on the runner.

A Dashboard Review can use the browser. Provision it once on the runner
([browser validation](coordinator/browser-validation.md#provisioning));
otherwise the review runs without it and says so.

If preparation fails, fix the reported problem and reapply the label. If the
coordinator refuses the run after the label is consumed, inspect its Actions
summary before requesting the work again.

DK Results uses its own standard checkout, created the same way. Install
`relomy-factory` on DK Results and set the `relomy/factory_ops` repository
variables `FACTORY_APP_CLIENT_ID`, `FACTORY_APP_SLUG` and `FACTORY_APP_KEY_FILE`
to the App's client ID, slug and absolute private key path on the runner.
The receiver mints a token scoped to DK Results to fetch main, check the request
and consume its label. For Implement and Explore, whose label is on an issue,
the token has Contents read and Issues write. For Review, whose label is on a
pull request, it also has Pull requests write, which removing a pull request's
label requires. The App's installation already grants that permission. The
coordinator mints a fresh token scoped to DK Results with the operation's
permissions in the table. A missing installation or `.factory.json` refuses the forwarded
request before any GitHub write, as above.
The DK Results sender is the [forwarder](#forwarder). DK Results has no
browser target, so its Review runs without the browser.
Provision the separate `relomy/factory_ops` Actions write credential in the DK
Results Actions secret `FACTORY_DISPATCH_TOKEN`. Check the runner has `uv`,
the [private setup grant](coordinator/private-git-setup.md) for the locked
`dfs-common` dependency, and the required
[activity labels](coordinator/issue-activity.md#what-the-label-means) in DK Results.

An existing label generates no event when the forwarder goes live. To request
an operation on an already labeled issue or pull request, the owner can manually
dispatch the receiver on
`main` with the `operation`, `target_repo=relomy/dk_results` and the
issue or pull request number. The receiver checks that the latest request label event came
from the owner before it consumes the label. To exercise automatic
forwarding instead, remove and reapply the label after both workflows and
credentials are in place.

#### Forwarder

A source repository forwards its request labels with one workflow, <!-- docs-paths: ignore-next-line -->
`.github/workflows/factory-dispatch.yml`, a copy of the canonical template
`scripts/onboard/factory-dispatch.yml`. Onboarding adds it by pull request, and
`--check` flags a copy that differs from the template. A test fails if this
description and the template disagree.

| Event                 | Label             | `operation` |
| --------------------- | ----------------- | ----------- |
| `issues`              | `agent:implement` | `implement` |
| `issues`              | `agent:explore`   | `explore`   |
| `pull_request_target` | `agent:review`    | `review`    |

Each event is of the `labeled` type, and a label on an issue that is a pull
request is not forwarded. The forwarder runs only when the sender is the
repository owner, and for `pull_request_target` only from a same-repository head:
GitHub gives fork pull requests no secrets, and the forwarder never checks out
or runs pull request code. It has no `GITHUB_TOKEN` permissions. It dispatches
`factory.yml` on `main` in `relomy/factory_ops` with the
`FACTORY_DISPATCH_TOKEN` secret and the inputs above: `target_repo` is the
repository it runs in, read from the workflow
context, so the template names no repository.

The forwarder uses `pull_request_target` so that a label on a conflicted pull
request still forwards: GitHub does not run `pull_request` workflows on a pull
request with a merge conflict. It is safe on this trigger: it checks out
nothing, has no `GITHUB_TOKEN` permissions, forwards only when the sender is
the repository owner and only from a same-repository head, and
`pull_request_target` runs the default branch's copy of the workflow.

In a public repository, GitHub blocks `pull_request_target` by default since
2026-12-02 (private and internal repositories are unaffected). A public source
repository therefore needs a repository Actions policy that allows
`pull_request_target` (and `issues`) for `factory-dispatch.yml`. The policy
must be active, not disabled or in evaluate mode. <!-- docs-paths: ignore-next-line -->
Scope the policy's workflow path to `.github/workflows/factory-dispatch.yml` alone:
a policy whose path is `~ALL` restricts every workflow, so one that allows only
the forwarder's events blocks the repository's other workflows, such as CI on
`push`. The policy should not restrict actors. If it does, it must list both
the owner and `relomy-factory[bot]`, because App-sent label events otherwise
fail (ADR 0013, item 8). Onboarding checks this, and in fix mode creates the policy (through the operator's `gh`, never the App) when a public repository has none for the forwarder; it never changes an existing one.

The repository variable `FACTORY_FORWARDER_RUNS_ON` chooses the forwarder's
runner ([ADR 0018](adr/0018-a-repository-variable-chooses-the-forwarders-runner.md)). Its value must be a JSON list of runner labels, such as
`["ubuntu-latest"]`. Unset means that GitHub-hosted default. To go back to
hosted, delete the variable
(`gh variable delete FACTORY_FORWARDER_RUNS_ON -R <owner/repo>`); don't set it
to blank or whitespace.

- This repository leaves it unset, so its request labels run on the hosted
  default.
- **Order:** set the variable only after the runner it names is registered to
  that repository. Otherwise forwarder jobs sit queued and nothing is forwarded.
- A public repository has no self-hosted runner registered
  ([relomy/factory_ops#93](https://github.com/relomy/factory_ops/issues/93)), so
  leave the variable unset there.
- The runner choice is a repository setting and doesn't show in diffs.
  `gh variable list -R <owner/repo>` shows it.

#### Onboarding

Onboarding a source repository is installing the `relomy-factory` App on it,
then running one command: `npm run onboard -- <owner/repo>`. The command needs
a valid `.factory.json` on the default branch, which it never writes, and the
shared [dispatch token file](#dispatch-token), created once for every
repository.

`npm run onboard -- <owner/repo>` fixes what is missing or drifted among the
factory's labels, the dispatch secret and the forwarder, after the same
assessment as the check below, and marks each piece it changed as fixed. The App
installation token ensures the factory's labels (the five `agent:*` request
labels and the triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `needs-decision` and
`parked`; one table in `scripts/onboard/labels.ts`): it creates a
missing label with the table's colour and description, and updates the colour
and description of one that differs. It never renames or deletes a label and
never touches one outside the table, so re-running the command is how a new or
changed label reaches an onboarded repository. Updating a label needs the same
Issues write grant as creating one. The operator's `gh` sets
`FACTORY_DISPATCH_TOKEN` from the shared [dispatch token file](#dispatch-token),
passing the value on stdin, never in
argv, and never printing it. When the secret is missing, the token file is
read before any write: a missing, empty or group- or world-readable file blocks
the secret with an explanation and stops the command with nothing written, no
label and no pull request. For a missing
or differing [forwarder](#forwarder), the operator's `gh` commits the template
to the branch `factory/onboard-forwarder` through GitHub's contents API, so the
operator is the commit's author and committer, and the App installation token,
with Pull requests write only, opens the pull request, so the operator is
notified. The App has no Workflows permission, so no App write touches
`.github/workflows/`. Committing a workflow file needs the `workflow` scope on
the operator's `gh` (`gh auth refresh -s workflow`). A branch an earlier run
left is reused. While the onboarding pull request is open, the forwarder is
reported missing with a link to it, and nothing is written. Merge it to finish.
A second run changes nothing. The preconditions are the check's: a missing
installation or `.factory.json` stops the command before any write, and is
reported blocked with its hint, since only the operator can fix it. The command
exits non-zero when anything is blocked; an open onboarding pull request is
not a failure.

`npm run onboard -- <owner/repo> --check` reports, read-only, whether a source
repository has each onboarding piece: the `relomy-factory` installation, a valid
`.factory.json` on its default branch, the factory's labels (missing ones, and
each label whose colour or description differs from the table, by name; colour
is compared without case or a leading `#`), the `FACTORY_DISPATCH_TOKEN` secret
(by name; GitHub never returns its value) and a
forwarder identical to the template. Each
piece is present, missing or blocked, with a fix hint. A missing installation or
`.factory.json` stops the check before anything else is read, and so does a
read that fails, which blocks the piece it was for. The command reads
the App settings from `relomy/software_factory`'s `FACTORY_APP_*` repository
variables with the operator's `gh`, looks up the installation through the
writer's App token minting, and
exits non-zero when anything is missing or blocked. `--json` prints the report as
JSON for scripts.

Both modes also check the repository's Actions policies, and neither ever
creates or edits one. The operator's `gh` reads them
(`GET /repos/<owner>/<repo>/actions/policies`, then each policy by id).
An active policy whose workflow paths take in the forwarder blocks the piece
when its event list leaves out one of the template's events (`issues`,
`pull_request_target`), or its actor list leaves out the App (its installation,
or the App itself) or the operator (as a user). A policy that is disabled or in
evaluate mode, or one for other workflows, blocks nothing. The hint links each
blocking policy's own settings page, as GitHub's API links it
(`https://github.com/<owner>/<repo>/settings/actions/rules/<id>`); fix the
policy there, or through the API (the operator's `gh` can create one with `POST /repos/<owner>/<repo>/actions/policies`, which the hint prints as a ready command).

An active policy that restricts the forwarder and whose workflow paths are
anything but the forwarder's own (`~ALL`, none, or a pattern such as
`.github/workflows/*.yml`) restricts the repository's other workflows too.
The row then carries a warning naming the policy, and its hint links it, to
scope its workflow path to the forwarder. The warning does not change the
row's status or the exit code: the forwarder still works, and onboarding cannot
judge the other workflows.

A private repository needs no policy, so only a blocking one is reported. For a
public repository (read from `repos/<owner>/<repo>`), the row is also missing
unless an active policy for the forwarder allows `pull_request_target`. The
row names each policy meant for the forwarder (its workflow paths take in the
forwarder, or it allows `pull_request_target`) and why it does not qualify: it
is disabled or in evaluate mode, it leaves out one of the template's events,
the App or the operator, or its workflow paths leave out the forwarder. The
hint then links each one's settings page, to fix it there; with no such policy,
it links the Actions settings. Both hints name the policy
`factory-dispatch: allow pull_request_target` and print a `gh api --method POST
repos/<owner>/<repo>/actions/policies --input -` command with its JSON body (the
template's events, the forwarder's path, no actor rule). `--check` exits non-zero
on the missing row. Fix mode creates that policy, through the operator's `gh`,
only when no policy is meant for the forwarder; with one that does not qualify,
or a blocking one, it writes nothing and reports the row blocked.

#### Dispatch token

Every source repository's `FACTORY_DISPATCH_TOKEN` holds the same value: one
fine-grained owner token whose only access is Actions write on
`relomy/factory_ops`, so per-repository tokens would have identical scope
(ADR 0013 keeps this secret an owner token). It lives in
`~/.config/software-factory/dispatch-token` with mode 0600.

To create it, open
<https://github.com/settings/personal-access-tokens/new>, choose resource owner
`relomy`, repository access "Only select repositories" with
`relomy/factory_ops`, and repository permission Actions: read and write.
Choose **No expiration**: a fine-grained owner token on a personal account may
be non-expiring, and its only access is starting that repository's workflows.
Generate the token, then save it without echoing it to the terminal or shell
history, for example:

```sh
mkdir -p ~/.config/software-factory
install -m 600 /dev/null ~/.config/software-factory/dispatch-token
pbpaste > ~/.config/software-factory/dispatch-token
```

Fix mode (`npm run onboard -- <owner/repo>`) sets the secret where it is
missing, and also re-sets it when it replaces a forwarder that differs from the
template: the template dispatches `relomy/factory_ops`, which an old
repository's token cannot reach. It opens the replacement pull request first
and re-sets the secret on that one repository only if the pull request opened.
It reads the token file before any write, so an unusable file stops it with
nothing written. The secret is written when the pull request opens, not when it
merges, so until the operator merges, the old forwarder fails with the new token
and a request label applied then is not forwarded; merge straight after the run
and re-apply the label if it was missed. A failed secret write after the pull
request opened is reported blocked, and a second run does not retry it.

`--refresh-secrets` stays banned until every forwarder targets
`relomy/factory_ops` (#905): it re-sets the secret on every served repository
with a forwarder, matching or not, so with the new token it breaks every
forwarder that has not moved.

**Operator step, before the first fix run.** The operator's token file holds the
old token and the factory user's file holds the new one. Promote it, streaming
without echo and never with `set -x`; the new file is written under a temporary
name in a `umask 077` subshell and swapped in only if non-empty, so a failed
`sudo` cannot truncate the old token. Run one line at a time, and never `cat`
either file to the terminal:

```sh
cd / && (umask 077 && sudo -n -H -u factory cat /Users/factory/.config/software-factory/dispatch-token | cat > "$HOME/.config/software-factory/dispatch-token.new")
cd / && test -s "$HOME/.config/software-factory/dispatch-token.new" && chmod 600 "$HOME/.config/software-factory/dispatch-token.new" && mv "$HOME/.config/software-factory/dispatch-token.new" "$HOME/.config/software-factory/dispatch-token"
cd / && sudo -n -H -u factory cat /Users/factory/.config/software-factory/dispatch-token | cmp - "$HOME/.config/software-factory/dispatch-token" && stat -f '%Lp %z' "$HOME/.config/software-factory/dispatch-token"
```

`cmp` prints nothing on a match and only a byte offset on a mismatch; `stat`
must show mode `600`. The rollback copy of the old token is
`~/.config/software-factory/dispatch-token.pre-fo99`; keep it until #905
retires the old token.

To rotate it, after a suspected leak or as a deliberate rotation, regenerate
the token on its settings page
(<https://github.com/settings/personal-access-tokens>) and overwrite the file
the same way; the mode stays 0600. Then re-set the secret on every onboarded
repository, because `npm run onboard -- <owner/repo>` sets it only where it is
missing or where it replaces a differing forwarder:

```sh
npm run onboard -- --refresh-secrets
```

The command lists the operator's own non-archived repositories with the
operator's `gh` and assesses each as the check above does, to find the served
ones: the App installed and a valid `.factory.json` on the default branch.
Every App installation token is scoped to one repository, so the App does not
list its installation's repositories. On each served repository that has a
forwarder file, the operator's `gh` re-sets `FACTORY_DISPATCH_TOKEN` from the
token file, the value on stdin; a forwarder that differs from the template
still dispatches with the secret, so it is re-set too, and the forwarder's fix
hint is kept. A served repository without a forwarder is listed as not
onboarded, with the fix hint, and its secret is left alone; an empty repository
has no `.factory.json`, so it is not served, and every other unserved
repository is left out of the report. A missing or group- or world-readable
token file, or App settings or an App key that cannot be read, stops the
command with an explanation before any repository is listed. Any other failure
is one repository's: a failing installation lookup or read is listed as blocked
on that repository, and the command goes on with the rest. The command exits
non-zero when anything is blocked; `--json` prints the report as JSON.

### Request labels

Apply `agent:implement` or `agent:explore` to an issue to request Implement or Explore. The [forwarder](#forwarder) checks the request label because the operator and the writer credential can share an actor. Coordinator writes to `agent:in-progress` never match these requests.

Apply `agent:review` to an open same-repository pull request to request Review. GitHub delivers pull request labels through `pull_request_target`, and issue labels through `issues`. Applying `agent:implement` or `agent:explore` to a pull request starts no factory operation. The forwarder runs from the default branch and sends the receiver only the repository, operation and number. The coordinator verifies any factory marker before starting Review. The factory's two reviews of a pull request differ: the one inside the implement run uses `coordinator/prompts/review.md`, and the automatic one (`--review-pr`) and a review asked for with `agent:review` use the one-page `pr-review.md` in up to three turns, review, list, fix ([ADR 0019](adr/0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)). See [GitHub's workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target).

The receiver checks and consumes the label before it calls the coordinator ([Forwarded requests](#forwarded-requests)).

Each consumed label is handled at most once. Reapplying `agent:implement` and
manually dispatching `implement` both route by saved state: first run,
publication recovery, retry, or refusal. Publication recovery keeps its exact
commit guard; an eligible ended run retries from current `main` after archiving
its record. Retry eligibility, the three-run cap and the no-new-input refusal
are described in [run lifecycle](coordinator/run-lifecycle.md#retry). The
Actions summary gives the refusal code and next action. The operator removes a
stale activity label by hand in GitHub. Requests that expire in the queue keep their label. To
re-request, remove the label if present and add it again.

Queued jobs use current label presence. Reapplying a label while the first job is still queued collapses into that job. If an earlier job already consumed the label, a still-queued request can consume the reapplied label, and the request for the reapplication then finds it absent.

### Cancellation

Prefer letting the coordinator's deadline end a run. Cancelling from Actions may stop the coordinator before its cleanup finishes: the runner escalates signals within seconds, while the native close can take up to 30 seconds. A cancelled run can leave a stale lease, a `running` record and the `agent:in-progress` label on the issue. Recover locally with the operations in [coordinator/README.md](../coordinator/README.md): `status` to find the record, inspect it, clear the lease if its owner is gone, `abandon` to retire the record, then remove the stale label in GitHub. Each of those is a deliberate operator action; the workflow never does them.

## Changed production mutation run (manual)

`mutation.yml` is `workflow_dispatch` only. It is not part of `ci.yml`, so PRs and
pushes never queue behind it. Inputs: base ref, head ref (default: the dispatched
ref), comparison mode (`merge-base` or `direct`), explicit `paths` (space- or
newline-separated; give either `paths` or `base`, never both) and a runtime budget in
minutes (default 30). Refs are resolved to commit SHAs before the run, and the report
records them. The job runs on a GitHub-hosted `ubuntu-latest` runner with a 350-minute job limit.
`npm run mutation:staged`, `npm run mutation:diff` and `npm run mutation:paths` are the main local routes. See
[mutation testing](mutation-testing.md) for the score policy, selectors, reports,
runtime estimates and platform limits.
