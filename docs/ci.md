# CI

## Automatic CI

`ci.yml` runs on pull requests and pushes to `main`: format, lint, typecheck, dependency boundaries, the documentation-path check and the unit tests, which run in parallel parts ([the split](#the-unit-test-split)). `npm test` runs the same checks locally, with the whole unit suite in one run. `pr-text.yml` checks the pull request's title and body ([pull request text](#pull-request-text)). The hosted Linux job skips the Seatbelt tests; the advisory [macOS job](ci-macos-seatbelt.md) runs them.

**New CI checks are steps in the existing `test` job of `ci.yml`, not new jobs**, because each job repeats checkout, pnpm and install. The exceptions are the macOS `seatbelt` job in its own workflow, which needs a different operating system, the `pr-text` job in its own workflow, which [runs on other events](#pull-request-text), and the `unit` parts and the `spawn-counts` job of the [unit-test split](#the-unit-test-split). `scripts/workflow-runner.test.ts` pins the inventory of workflow files and job ids (`WORKFLOW_INVENTORY`); changing it needs the operator's approval in the PR.

**Drafts are skipped.** The `test`, `unit`, `spawn-counts` and `pr-text` jobs skip draft pull requests, and a skipped job satisfies a required check. While the pull request is a draft, the factory runs its review and the checks in [`.factory.json`](../.factory.json): the static checks and `npm run test:contract`, the contract test files listed in `package.json`, which include the files that broke CI most often (#1169). Marking the pull request ready starts CI and the title and body checks. CI's run is the first full run of the unit suite for the factory's change. Merge only when CI and the `pr-text` check are green. There is no pre-push hook (#437), so run the tests for what you touched before pushing.

The `test` job runs the checks that need to run once: format, lint, typecheck, boundaries, documentation paths, the mutation tool's tests when the change touches mutation tooling (`scripts/ci-mutation-tool-trigger.ts` decides; [where those tests run](mutation-testing.md#where-the-tools-tests-run)).

### The unit-test split

The unit tests run in the `unit` job, a matrix of parts that run in parallel, each on its own hosted runner with the same pinned setup as `test`. The whole suite has taken 136 to 297 s on a hosted runner against the runner's 300 s limit (`scripts/run-unit-tests.ts`), so one slow runner could fail a good pull request (#1355). Each part works out its own files: `node scripts/unit-test-files.ts general <part> <count>` prints every `<count>`-th file of the sorted general list, starting at the part's own place, so part 1 of 2 is every other file from the first and part 2 is the rest. There is no list of files or timings to maintain. An invalid part or count is a usage error (exit 2), and the step reads the list before it starts the runner, so a part that selects nothing cannot pass. `npm run test:unit` and `npm test` still run the whole suite.

**Add a part when a part regularly passes 200 s:** add the number to `matrix.part` in `ci.yml`; the count comes from `strategy.job-total`. The 300 s limit stays. Read each part's time in its `Run deterministic tests, one part` step; its `file times (<n> CPUs, <m> at once):` line names every file's time. The `model name` line in its `Record host load before the tests` step names the runner's CPU model: compare times between runs on the same model. A hosted runner has 4 CPUs and runs 4 files at once (`hostLimits` in `scripts/run-unit-tests.ts`).

The `spawn-counts` job needs every part, so a failed part fails the run and no counts are combined for it. It downloads the parts' `spawn-counts-part-<n>` artifacts, checks that together they hold exactly the general list, prints the run's one `spawns: <n> from <m> files` line and uploads the one `spawn-counts` artifact (`spawn-counts.json`) for a scheduled job outside this repository ([spawn counts](TESTING.md#spawn-counts)). That job skips a run with two `spawns:` lines, so a part prints `spawns (part 1 of 2): ...` (`FACTORY_SPAWN_PART`) and uploads under its own name. Unlike the runner's own report, a gap in the combined counts fails the job. Two diagnostic steps around each part's tests log host load (the first also the CPU model) and cannot fail the job.

### pnpm in CI

`ci.yml`, `mutation.yml` and `pr-text.yml` install the pin ([the pnpm pin](../coordinator/README.md#the-pnpm-pin)) with `pnpm/action-setup` (full-SHA pinned, reading `packageManager` from the root `package.json`) before `setup-node`, on hosted Linux and macOS alike, so a bump needs no CI host action. The action bootstraps itself with npm and then switches to the pin, so corepack is never involved. When a CI install fails on a version, read the `Report the pnpm in use` step in `ci.yml` first.

- `pr-text.yml` installs the root project only, for the title check's `ts-standard` bin.
- Both projects install with `pnpm install --frozen-lockfile --ignore-scripts`; no install script is needed: Sandcastle's native `machServices` option replaced the old install-script patch ([ADR 0014](adr/0014-native-mach-grant-on-sandcastle-0-18.md)), and the one patch the coordinator project carries now (the signal handler, [a cancelled run](coordinator/run-ends.md#a-cancelled-run)) is a `pnpm patch` that the frozen install applies itself, scripts off included.
- `setup-node` caches with `cache: pnpm` and needs the action first, because it asks pnpm for its store path.
- The real-browser tests need [provisioned browser tooling](coordinator/browser-validation.md#provisioning) and a Dashboard checkout, so they skip on every CI runner.
- The `factory_ops` receiver runs `npm run setup` on its own host without the action, so the runner account needs the pin installed (host check and bump: [the pnpm pin](../coordinator/README.md#the-pnpm-pin)).

### Pull request text

The `pr-text` job of `pr-text.yml` checks the title against the commit-subject format ([CODING_STANDARDS.md](../CODING_STANDARDS.md#enforced-by-tooling)) and the `#N` references in the body. It runs when a pull request is opened, pushed to, reopened, marked ready or edited. It has its own workflow because `edited` applies to a whole workflow: in `ci.yml`, a corrected title or description reran every job on unchanged code and cancelled a run in progress. The two workflows have separate concurrency groups, so neither cancels the other.

When a check fails, edit the title or description: that starts a new run, with no push. A draft is skipped, so bad text on a draft is reported only when the pull request is marked ready. Each check reports its own result: a bad title or a failed install does not hide the body check.

`edited` also fires when the base branch changes. CI does not: it runs again only when the head commit changes too.

### PR issue references

This check is hygiene, not a gate: it runs the script from the pull request's own head, so a pull request can change what it checks.

The body check is `scripts/pr-issue-references.ts`; the `GH-N` form is not checked. It needs only Node. It reads the current body from the REST API, so re-running the job also checks edited text. Check a draft body before `gh pr create` with the command in [WORKFLOW.md](WORKFLOW.md).

The rule lives in `coordinator/issue-references.ts`, shared with the coordinator: before it opens or updates a pull request, publication repairs a body that breaks the rule in every served repository, and reports each repair as a warning in the run report ([run-lifecycle.md](coordinator/run-lifecycle.md)). The `pr-text` check stays for pull requests opened by hand. Only an unmarked `#N` needs the API (to tell a pull request from an issue), so `GITHUB_REPOSITORY` and `GITHUB_TOKEN` matter only then; without a token, a private repository answers 404 and the error says the token is unset. `--body-file -` reads stdin.

#### Claude Code hook

A `PreToolUse` hook in `.claude/settings.json` runs `scripts/pr-reference-hook.ts` before each Bash command in a Claude Code session in this repository (worktrees included). It applies the same rule to `gh pr create` and `gh pr edit` with `--body`/`-b` or `--body-file`/`-F` (chains and the `--body "$(cat <<'EOF' ... EOF)"` form are found), and to `gh pr merge`, where it reads the pull request's current body with `gh pr view`, because merging is when `Fixes #N` closes issues. On an unmarked `#N` it exits 2, which blocks the command, and its stderr names each `#N`; fix the body and run the command again.

- A command with no body flag (`gh pr create --fill`, `gh pr edit --title`) is allowed.
- When the check cannot run (`gh auth token` or the API failing, an unreadable `--body-file`, a body the shell expands), the hook fails open: it allows the command with a stderr warning.
- Only Claude Code sessions in this repository are covered. Codex agents, a terminal `gh`, a nested shell and the web UI rely on the `pr-text` check.

## Runners

Every workflow job runs on a GitHub-hosted runner, and no self-hosted runner is registered to this repository. `scripts/workflow-runner.test.ts` fails any `runs-on` that is not `ubuntu-latest` or `macos-latest`, and any workflow text naming a self-hosted label or `CI_RUNNER_MODE`; the one dynamic value is the forwarder's `FACTORY_FORWARDER_RUNS_ON` expression, which names no label itself. The repository is public, so fork pull request code reaches only hosted runners, and registering a self-hosted runner here would break that. The registry stays empty (`gh api repos/relomy/software_factory/actions/runners` returns none).

| Job                      | Workflow             | Runner          | Seatbelt tests |
| ------------------------ | -------------------- | --------------- | -------------- |
| `test`                   | `ci.yml`             | `ubuntu-latest` | skip           |
| `unit` (parts)           | `ci.yml`             | `ubuntu-latest` | skip           |
| `spawn-counts`           | `ci.yml`             | `ubuntu-latest` | none           |
| `seatbelt`               | `macos-seatbelt.yml` | `macos-latest`  | run            |
| `mutation` (manual only) | `mutation.yml`       | `ubuntu-latest` | skip           |
| `pr-text`                | `pr-text.yml`        | `ubuntu-latest` | none           |

The `seatbelt` job is advisory and runs nightly (`17 7 * * *`) and by manual dispatch only, not on pull requests or pushes. It gates itself on the Seatbelt tests having executed: [ci-macos-seatbelt.md](ci-macos-seatbelt.md).

### Hosted drift

A hosted runner has no git identity, and its temporary directory, `xcrun` and CPU count (4 on `ubuntu-latest`) differ from a developer Mac. The unit runner supplies its own git identity and isolated `HOME` and `TMPDIR` ([TESTING.md](TESTING.md#unit-runner)), so the suite does not rely on the host. A hosted Linux run of the whole suite took 136 to 297 s in the samples behind #1355, so CI splits it ([the split](#the-unit-test-split)); each `unit` part has the 10-minute job limit, and if a part nears 8 minutes, profile the slowest files before raising anything.

## Pipelines in workflow steps

A `run:` step without an explicit `shell:` runs as `bash -e`, without `pipefail`: in `cmd | tee log`, a failing `cmd` leaves the step green. Preserve the status of any pipeline that matters, with `shell: bash` (which adds `-o pipefail`) or an explicit `"${PIPESTATUS[0]}"`. `|| true` is only for genuinely optional output.

## Factory requests

The receiver is not in this repository. The Factory dispatch workflow, `factory.yml`, and the self-hosted product runner live in the private `relomy/factory_ops` ([its doc](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)). A request label here runs the [forwarder](forwarder.md), which dispatches the receiver ([forwarded requests](forwarded-requests.md)). The receiver fast-forwards the factory user's checkout of this repository and runs the coordinator from it, so this repository holds the code the receiver runs (`scripts/forwarded-request.ts`, `scripts/factory-checkout-refresh.ts`, `coordinator/`) but no workflow that runs on the Mac. `factory.yml` in `relomy/factory_ops` runs these from the fast-forwarded checkout, so they are an external interface that `scripts/receiver-interface.test.ts` pins: `scripts/factory-checkout-refresh.ts`, `scripts/forwarded-request.ts`, `scripts/coordinator-command.ts`, `scripts/auto-review.ts` and `npm run setup`. To remove one, stop the workflow calling it, merge that, then delete it here and drop it from the test's list. To rename one, add the new path to the list beside the old one, switch `factory_ops` to the new path, then remove the old path and drop it from the list. What `scripts/coordinator-command.ts` spawns is internal and may be renamed together with its reference. `scripts/coordinator-command.ts` takes no arguments and builds and spawns the coordinator command of an `OPERATION` (implement, explore, review or update-branch) from the environment (`NUMBER`, `FORWARDED_CHECKOUT`, `APP_KEY_FILE`, `APP_CLIENT_ID`, `APP_SLUG`, `CLAUDE_TOKEN_FILE`, optional `LANGFUSE_ENV_FILE`, and the runner's `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`, which it forwards as `--actions-run-id` and `--actions-run-attempt` for a review when both are set). `scripts/auto-review.ts` runs `plan` (reads `IMPLEMENT_RECORD`, writes `pr=<n>` to `$GITHUB_OUTPUT`, and plans nothing, with an empty `pr=` and no ledger row, when the record's `status` is `needs-human`: the run needs the owner), `start` and `record` (`TARGET_REPO`, `REVIEW_PR`, `REVIEW_OUTCOME`, `REVIEW_RECORD`) against an append-only JSONL ledger on the factory host, `~/.local/share/software-factory/auto-review/reviews.jsonl` or `$AUTO_REVIEW_LEDGER`.

The outcome of a request is visible in Actions ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)). The workflows are transport and display: the coordinator owns admission, the lease, cleanup, publication and reporting. Manual runs from the operator's shell go through the [factory-user wrapper](../coordinator/README.md#run-as-the-factory-user).

- [forwarded-requests.md](forwarded-requests.md): what the receiver checks, App permissions per operation, the request labels.
- [forwarder.md](forwarder.md): the `factory-dispatch.yml` workflow a source repository carries.
- [onboarding.md](onboarding.md): `npm run onboard` and its check.
- [dispatch-token.md](dispatch-token.md): creating and rotating `FACTORY_DISPATCH_TOKEN`.

### Cancellation

Prefer letting the coordinator's deadline end a run. Cancelling from Actions may stop the coordinator before its cleanup finishes: the runner escalates signals within seconds, while the native close can take up to 30 seconds. A cancelled run can leave a stale lease, a `running` record and the `agent:in-progress` label on the issue. Recover locally with the operations in [coordinator/README.md](../coordinator/README.md): `status` to find the record, inspect it, clear the lease if its owner is gone, `abandon` to retire the record, then remove the stale label in GitHub. Each of those is a deliberate operator action; the workflow never does them.

## Changed production mutation run (manual)

`mutation.yml` is `workflow_dispatch` only and not part of `ci.yml`, so PRs and pushes never queue behind it. It runs on a GitHub-hosted `ubuntu-latest` runner; its inputs are in the workflow. `npm run mutation:staged`, `npm run mutation:diff` and `npm run mutation:paths` are the main local routes. See [mutation testing](mutation-testing.md) for the score policy, selectors, reports, runtime estimates and platform limits.
