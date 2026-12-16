# CI

## Automatic CI

The CI workflow checks formatting, Oxlint and repo-relative Markdown paths on pull requests and pushes to `main`. Docs-only pull requests run the full `test` job, including the documentation-path check and issue-reference check.

**Drafts are skipped.** The `test` job has `if: github.event_name != 'pull_request' || !github.event.pull_request.draft`. For a non-draft pull request CI runs on `opened`, `synchronize`, `reopened` and `edited`, and on `ready_for_review`; a draft gets none of them. Pushes to `main` and manual dispatches are unaffected. The reason: a factory run opens a draft pull request while it still runs its own review and final checks (`npm test`) on the same Mac, and a CI run started by that draft is a second full suite on the same 12 cores. The factory has already run its checks on that commit, so CI adds value when the pull request is ready for review. A pull request the review gate holds as a draft gets CI when the operator marks it ready. A job skipped by `if:` reports as skipped, which satisfies a required check, so a draft does not block on one. CI is still the gate: the operator merges only on a green check, which a draft never has until it is marked ready.

**Rule: new CI checks are steps in the existing `ci.yml` job, not new jobs.** Hosted runners bill each job rounded up to a minute, so a 10-second job should not cost one. `scripts/workflow-runner.test.ts` enforces it by pinning the inventory of workflow files and job ids (`WORKFLOW_INVENTORY`); changing the inventory needs the operator's approval in the PR.

The first step after checkout and `setup-node` in the `test` job checks issue references in the pull request body (`scripts/pr-issue-references.mjs`). It needs only Node, not installed dependencies, so a bad body fails in about a second instead of after the format, lint and test steps. It runs on `pull_request` events (`if: always()`). Because later steps have the default `success()` condition, a failing body check skips the format, lint and test steps; fix the body and re-run the job. It fetches the pull request's current body from the REST API, not from the event payload, so editing the body and re-running the job checks the new text. The job's `permissions` are `contents`, `issues` and `pull-requests`, all `read`: the step reads the body and looks up each referenced issue. It checks `#N` references only; the `GH-N` form is not checked. The rule is `coordinator/issue-references.ts`, shared with the coordinator: before it opens or updates a pull request, publication repairs a body that breaks the rule (one marker per reference, `Refs ` before a bare `#N`) in every served repository, so a factory pull request does not fail this step on its own text. Each repair is a warning in the run report ([run-lifecycle.md](coordinator/run-lifecycle.md)). The CI check stays for pull requests opened by hand.

One accepted gap:

- A draft is skipped, so a bad body on a draft is reported only when the pull request is marked ready.

CI runs lint, the scripts typecheck (`npm run typecheck`), the dependency boundary check (`npm run boundaries`; [local-checks.md](local-checks.md#dependency-boundaries)), the documentation-path check and `npm run test:unit` as steps in the existing job. Locally, `npm test` runs those same checks. The output of the `npm run test:unit` step ends with one spawn total line, `spawns: <n> from <m> files` ([Spawn counts](TESTING.md#spawn-counts)); it is informational, cannot fail the step, and is read from main's CI output by a scheduled job outside this repository. There is no pre-push hook (#437): CI runs the full suite and is the gate for a push to this repository, from the factory or a human, and the operator merges only on a green CI check (decided 2026-11-24; branch protection is unavailable on this repository's plan). Run the tests for what you touched before pushing, and `npm test` when unsure. `npm run acceptance` runs formatting, `npm test` and independent acceptance. Independent acceptance also verifies, in a disposable repository, that publication honours a pre-push hook it supplies in the approved tree.

Two diagnostic steps bracket `npm run test:unit`: "Record host load before the tests" and "Record host load after the tests" print the UTC time and `uptime` (the 1, 5 and 15 minute load averages). The runner is a shared Mac whose load varies, and nothing yet shows whether slow test steps come from other work on it. Read the two lines in the job log and join them to the step's duration to see whether slow runs start on a loaded host. The steps are diagnostics only: each has `continue-on-error: true` and its commands end in `|| true`, so they cannot fail the job, and the after step has `if: always()` so a failed, timed-out or cancelled test step still logs its load. They are steps, not a job, per the rule above.

The last step runs `npm run test:mutation-tool` only when the change touches `scripts/mutation*`, the Stryker configuration or Stryker's entries in a lockfile (`scripts/ci-mutation-tool-trigger.ts` decides, and runs the tests when it cannot compare the base); those tests are not in `npm run test:unit` ([where they run](mutation-testing.md#where-the-tools-tests-run)).

The doc index in [README.md](../README.md) says which doc covers which topic.

### pnpm in CI

`ci.yml` and `mutation.yml` both install the pin ([the pnpm pin](../coordinator/README.md#the-pnpm-pin) states it) with `pnpm/action-setup` (full-SHA pinned, reading `packageManager` from the root `package.json`) before `setup-node`, on the hosted runner and on the self-hosted Mac alike, so `CI_RUNNER_MODE` works in both directions and a bump needs no CI host action. The action bootstraps itself with npm and then switches to the pin, so corepack is never involved; on the Mac it puts pnpm and its store under the runner account's `setup-pnpm` directory. The "Report the pnpm in use" step in `ci.yml` is a permanent diagnostic: it prints `command -v pnpm`, `pnpm --version` and whether corepack is on `PATH`; read it first when a CI install fails on a version.

- `setup-node` caches with `cache: pnpm` keyed on `pnpm-lock.yaml` and `coordinator/pnpm-lock.yaml`. It needs the action first, since it asks pnpm for its store path. On the self-hosted Mac the cache restores (run 47447260627 at f8e14017: pnpm 12.26.0 from `pnpm/action-setup` under `/Users/cirunner/setup-pnpm/`); a hosted-runner restore is not recorded. `mutation.yml` installs the root project only, so it keys the cache on `pnpm-lock.yaml` alone.
- Both projects install with `pnpm install --frozen-lockfile --ignore-scripts`. No install script is needed, because Sandcastle's native `machServices` option replaced the local patch ([ADR 0014](adr/0014-native-mach-grant-on-sandcastle-0-18.md)). The real-browser tests also need [provisioned browser tooling](coordinator/browser-validation.md#provisioning) and a Dashboard checkout, which CI does not have, so they skip on both runners.
- `factory.yml` is the exception: its `npm run setup` step runs on the self-hosted Mac without the action, so it uses the host's standalone pnpm and needs the pin installed on the runner account (host check and bump: [the pnpm pin](../coordinator/README.md#the-pnpm-pin)).
- The trusted manual product CI workflow is exempt: it stays on npm ([Trusted manual product CI](#trusted-manual-product-ci)).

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

## Runner selection

`ci.yml` picks its runner from the repository variable `CI_RUNNER_MODE`.

| `CI_RUNNER_MODE`              | Runner                                                                                     | Seatbelt tests |
| ----------------------------- | ------------------------------------------------------------------------------------------ | -------------- |
| unset, or any value but below | GitHub-hosted `ubuntu-latest`                                                              | skip           |
| `self-hosted`                 | Mac runner `software-factory-ci` (labels `self-hosted, macOS, ARM64, software-factory-ci`) | run            |

Switch to the Mac: `gh variable set CI_RUNNER_MODE --body self-hosted`.
Fall back to hosted: `gh variable delete CI_RUNNER_MODE`, after [checking hosted CI](#check-hosted-ci-before-switching-back).

- The Mac runs as the shared `cirunner` account, which is not a security boundary. Run trusted code only.
- One runner serves every workflow, so CI queues behind other jobs.
- Copy `runs-on` from `ci.yml` or use self-hosted labels; a hard-coded `ubuntu-latest` bypasses the switch and `scripts/workflow-runner.test.ts` fails it. The one exception is the [forwarder](#forwarder), which `CI_RUNNER_MODE` does not move.
- A run keeps the runner label it was queued with. After a switch, cancel runs queued before it.

### Check hosted CI before switching back

The Mac can hide drift: it has a git identity, a macOS temporary directory, `xcrun` and many CPUs, and a hosted runner has none of them. Before deleting `CI_RUNNER_MODE`, run the suite on `ubuntu-latest` for one commit without touching the variable. `ci.yml` has a `runner` input on manual dispatch that overrides the variable for that run only:

```sh
gh workflow run ci.yml --repo relomy/software_factory --ref BRANCH -f runner=hosted
gh run list --repo relomy/software_factory --workflow ci.yml --branch BRANCH --limit 1
gh run watch RUN_ID --repo relomy/software_factory --exit-status
```

- `runner` is `hosted` or `self-hosted`; empty (and every other event) follows `CI_RUNNER_MODE`. Any value but `self-hosted` runs hosted, so a typo does not queue on the Mac.
- The dispatch runs the workflow file at `BRANCH`, so it needs `ci.yml` with `workflow_dispatch` on the default branch, which it has. Use `main` to check what is about to be relied on.
- The run shares the concurrency group `ci-CI-<ref>` with other runs on that ref, and a newer run cancels the older one. Dispatch one at a time per ref.
- Green means the `Run deterministic tests` step passed, including its totals line. It takes about 5 to 6 minutes on 2 CPUs against the 10-minute job limit: if a hosted run nears 8 minutes, profile the slowest files before raising anything.
- Hosted skips the Seatbelt tests (62 skipped on 2026-12-02), so a green hosted run does not replace the Mac run; both must pass.
- Do this after changing the runner-related parts of the suite (`scripts/run-unit-tests.mjs`, fixtures that spawn git, token or temporary paths), and at least before any switch. The last hosted-green `main` run before the 2026-12-02 repair was 2026-11-20, and 16 days of Mac-only CI let four causes accumulate.
- Then delete the variable (`gh variable delete CI_RUNNER_MODE`), which is the operator's step.

### Precondition: fork code must not reach the Mac

Nothing in the workflows stops a fork PR from running on the Mac. The protection is repository settings: the repository is private and fork PR workflows are disabled (`run_workflows_from_fork_pull_requests: false`). If either changes, for example the repository goes public, set `CI_RUNNER_MODE` to `hosted` or delete it first, and delete `FACTORY_FORWARDER_RUNS_ON` ([Forwarder](#forwarder)).

## Pipelines in workflow steps

A `run:` step without an explicit `shell:` runs as `bash -e`, without `pipefail`: in `cmd | tee log`, a failing `cmd` leaves the step green. Any pipeline whose command's exit status matters must preserve it, either with `shell: bash` (which adds `-o pipefail`; set it under `defaults.run` for the whole workflow) or by handling the status explicitly (for example `"${PIPESTATUS[0]}"`). `|| true` is only for output that is genuinely optional.

## Workflows on the Mac runner

All four run on `software-factory-ci` as the `cirunner` account. Read the workflow file for the current pins, inputs and gates; this section states what each one proves and where its trust ends.

### Trusted manual product CI

Workflow: `.github/workflows/manual-product-ci.yml`. Dispatch **Trusted manual product CI** on `main` (the job refuses other refs). It checks out the product revision pinned as a literal SHA in the workflow, then runs the checks in a temporary workspace through `scripts/prepare-product-ci.sh`. It does not update `/Users/cirunner/ci-checkout`.

- Change the pin only through review.
- It installs with npm and stays on npm until its pinned product revision moves: that revision carries an npm lockfile and is the Dashboard product checkout, not this repository, so the pnpm pin does not apply to it.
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
- Before the product shell runs, the Node probe (`scripts/credential-probe.mjs`) inspects its own and its supervisor's launch environments with `/bin/ps -E -ww`. It requires the expected PID, parent, UID, script path, stable start identity and the marker, and compares fingerprints against every byte window of the output. Missing processes, unreadable environments or invalid proof fail closed. It emits only `supervisor pass/fail` and `product pass/fail` on stdout; either failure stops the product and fails the task. A failure also prints `<role> check failed: <name>` on stderr, where the name is a fixed label (for example `marker` or `token-fingerprint`), never a value. The fingerprint comparison matches any byte window, so a short or common-word token can collide with an unrelated launch variable such as a branch name; real tokens are long enough that this does not happen.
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

## Factory requests

Workflow: `.github/workflows/factory.yml`. This workflow starts only when you dispatch **Factory dispatch** on `main`, and is kept for rollback until [#904](https://github.com/relomy/software_factory/issues/904) deletes it. A request label on this repository does not start it: the [forwarder](#forwarder) sends the label to the receiver, like any served repository's ([Forwarded requests](#forwarded-requests)). The outcome is visible in Actions ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)). It is transport and display: the coordinator still owns admission, the lease, cleanup, publication and reporting.

```sh
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=implement -f number=123
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=explore -f number=123
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=review -f number=45
```

- **Inputs:** `operation` (`implement`, `explore` or `review`) and `number` (a positive integer, validated in shell before anything else): the issue number, or for `review` the pull request number. There are no provider, model or runner inputs.
- **What it runs:** `node coordinator/cli.ts run --issue N`, `explore --issue N` or `review --pr N` against a checkout of `main` with `--runner sandcastle`. The workflow passes no `--provider` or `--model`: the coordinator takes the ``Model: `provider/model` `` entry of the request issue's provenance footer, its body's last non-blank line (`implement` and `explore`), or otherwise the operation's default, both from `coordinator/model-allowlist.ts` ([coordinator README](../coordinator/README.md), [ADR 0017](adr/0017-a-request-chooses-its-model-from-a-reviewed-allowlist.md)). The run and Explore reports name the source after the requested model, `request footer` or `default for <operation>`. The step passes both credentials, the persistent `--codex-home` (`~/.local/share/software-factory/codex-home`) and, when the `FACTORY_CLAUDE_TOKEN_FILE` repository variable is set, `--claude-token-file`; a request for a model whose credential is missing fails before model work. The runner is a constant in the workflow. The coordinator step decides success or failure. The job summary uses bounded outcome facts and recovery instructions, plus, for an `implement` or `review` run that GitHub stopped with a 403, the refused call and GitHub's reason ([writer identity](coordinator/writer-identity.md)). Detailed diagnostics remain in the coordinator log.
- **Runner and account:** the self-hosted runner `software-factory-mac-mini` (labels `self-hosted, macOS, ARM64, software-factory`), which runs as the factory user ([ADR 0016](adr/0016-factory-runs-execute-as-the-factory-user.md)) and holds the factory's model auth and canonical state directory. Until the runner moves, it still runs on the operator's account; see the ADR's staged cutover. Never the credential-free `software-factory-ci` runner, never GitHub-hosted runners. The job runs only on `refs/heads/main` and only for the repository owner.
- **Trust:** workflow code on the default branch runs with the factory user's full access ([ADR 0016](adr/0016-factory-runs-execute-as-the-factory-user.md)). This rests on a single trusted operator and key ([ADR 0013](adr/0013-github-app-installation-token-as-the-writer-identity.md)): only the operator dispatches and applies request labels, and only the operator's App key mints the writer's tokens. Reassess it if the repository gains another operator or key.
- **Token scoping:** the checkout uses `persist-credentials: false` and the coordinator receives no Actions token. Every request runs unattended as the GitHub App, including a local manual dispatch, so the runner needs no `gh` login. Manual runs from the operator's shell go through the [factory-user wrapper](../coordinator/README.md#run-as-the-factory-user). The coordinator step passes the repository variables `FACTORY_APP_KEY_FILE`, `FACTORY_APP_CLIENT_ID` and `FACTORY_APP_SLUG` (the key's absolute path on the runner and the App's public identifiers), and the coordinator mints a token scoped to Software Factory. Install `relomy-factory` on Software Factory. Missing or invalid configuration causes refusal. These runs record `github-app`. See the [writer identity rule](coordinator/writer-identity.md).
- **Claude auth:** the repository variable `FACTORY_CLAUDE_TOKEN_FILE`, read by the "Run the coordinator" step only, holds the token file's absolute path on the runner (a path, not a secret). When it is empty, a request whose model is a Claude model (the `implement` and `review` default) is refused by the coordinator before model work; the request label is already consumed, so reapply it after setting the variable. See [Claude subscription execution](coordinator/claude.md#factory-requests).
- **Telemetry (optional):** the repository variable `FACTORY_LANGFUSE_ENV_FILE`, read by the "Run the coordinator" step only, names a private key file. With it unset nothing changes. The file, its modes and the loader are described in [Langfuse observations](coordinator/observations.md#factory-requests).
- **Review:** `review --pr N` is a thin request for the existing PR review path ([README](../coordinator/README.md#review-a-factory-pull-request)). The workflow reads no saved state; the coordinator verifies any factory marker against its saved publication before taking the lease. A repeated Review is a new review, not a refusal.
- **Queueing:** the `factory` job (not the workflow) sets `concurrency: { group: factory, queue: max }`, which queues requests first-in-first-out instead of replacing a pending one (up to 100 pending runs). It is job level so that a run whose job `if:` is false is skipped without entering the group and queueing behind a real run. The coordinator's lease still decides whether a run may start. Do not add `cancel-in-progress`; it is invalid with `queue: max`.
- **Deadline:** the job timeout is 60 minutes, above the 30-minute deadline the workflow passes to every operation plus cleanup. The coordinator's deadline, not the job timeout, should end runs.
- **Refusals:** a refused request fails the job, for example a retry with no new input; a routing refusal of an Implement request also leaves one comment on the issue (ADR 0009), and if the App cannot post it the step summary is the only record. An implementation dispatch routes by saved state just like `agent:implement`; it does not refuse merely because a record exists. Inspect the coordinator step for the specific refusal.
- **Dispatch needs the file on the default branch:** `workflow_dispatch` only triggers a workflow whose file exists on the default branch ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)), and the job refuses other refs.
- **Lint:** actionlint 1.7.12 does not know the `queue` key of `concurrency` and reports it; GitHub documents it ([workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency)). Run `actionlint -ignore 'unexpected key "queue" for "concurrency" section' .github/workflows/factory.yml` until actionlint supports it. The pattern matches only that message; do not widen it.

### Forwarded requests

A served repository forwards a request label by calling the receiver: the
Factory dispatch workflow, `factory.yml`, in `relomy/factory_ops`
([its doc](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)).
It is not the `factory.yml` above, which only takes manual dispatches. Every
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

| Operation   | What needs write access                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `implement` | Contents: push the branch. Pull requests: the pull request. Issues: labels, reports and locking the issue's conversation                                                                                                                                                                                                                                                                                                                     |
| `explore`   | Issues: labels, the report, locking the issue's conversation and, for an architecture review, creating its candidate issues and closing the review issue. It needs only Contents read                                                                                                                                                                                                                                                        |
| `refresh`   | Nothing: Contents read only, to fetch the factory user's `software_factory` checkout before `scripts/factory-as-user.sh` or the receiver runs a command                                                                                                                                                                                                                                                                                      |
| `review`    | Contents: push fixes to the pull request branch. Pull requests: the request label, comments, body, ready state, activity labels on the reviewed pull request (`agent:needs-attention` included). A review does not lock the pull request, since GitHub refuses the App's comment on a locked one. Issues: still requested (the permission set is shared with `implement`), but not needed for the reviewed pull request's labels or comments |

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
fail (ADR 0013, item 8). Onboarding checks this but cannot create the policy yet.

The repository variable `FACTORY_FORWARDER_RUNS_ON` chooses the forwarder's
runner ([ADR 0018](adr/0018-a-repository-variable-chooses-the-forwarders-runner.md)). Its value must be a JSON list of runner labels, such as
`["ubuntu-latest"]`. Unset means that GitHub-hosted default. To go back to
hosted, delete the variable
(`gh variable delete FACTORY_FORWARDER_RUNS_ON -R <owner/repo>`); don't set it
to blank or whitespace.

- This repository sets it to its CI runner, `software-factory-ci`, so its
  request labels wait behind its CI.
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
labels and the triage labels `needs-triage`, `needs-info`, `ready-for-agent` and
`needs-decision`; one table in `scripts/onboard/labels.ts`): it creates a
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
policy there, in the browser.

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
it links the Actions settings, to create one. The command cannot create
a policy, so `--check` exits non-zero on the missing row, and fix mode reports
it blocked, as it does a missing installation, and exits non-zero.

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

Apply `agent:review` to an open same-repository pull request to request Review. GitHub delivers pull request labels through `pull_request_target`, and issue labels through `issues`. Applying `agent:implement` or `agent:explore` to a pull request starts no factory operation. The forwarder runs from the default branch and sends the receiver only the repository, operation and number. The coordinator verifies any factory marker before starting Review. See [GitHub's workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target).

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
records them. The job uses the same runner selection as `ci.yml`, so with
`CI_RUNNER_MODE=self-hosted` it occupies the single `software-factory-ci` runner for
its whole duration and blocks normal CI there. Dispatch it off-hours.
`npm run mutation:staged`, `npm run mutation:diff` and `npm run mutation:paths` are the main local routes. See
[mutation testing](mutation-testing.md) for the score policy, selectors, reports,
runtime estimates and platform limits.
