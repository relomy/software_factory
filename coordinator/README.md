# Coordinator

Optional host telemetry is disabled by default. See [Langfuse observations](../docs/coordinator/observations.md) for configuration, delivery bounds and synthetic manual verification.

Operator how-to for `coordinator/cli.ts`: run a command, read its exit code, recover a run. Flags and their combinations live in the usage text and option validation of `cli.ts`; this file does not restate them. For how a run flows, read [docs/architecture.md](../docs/architecture.md). Terms (source repository, run repository, task workspace, starting commit, end statuses) are in [GLOSSARY.md](../GLOSSARY.md).

## Install

Put the pinned standalone pnpm on `PATH`, then run `npm run setup` once per checkout (see its script in `package.json`), then `npm test`. The Sandcastle runner needs macOS (Seatbelt). Codex needs a task-owned Codex home (see [ADR 0003](../docs/adr/0003-task-owned-codex-home-for-auth.md)); Claude uses [private subscription provisioning](../docs/coordinator/claude.md). The fixture runner is the default.

### The pnpm pin

This is the one place that states the pnpm contract; other documents link here.

- The pin is the exact `packageManager` (`pnpm@<version>`) in the root and `coordinator/` `package.json`, which `scripts/pnpm-invariant.test.ts` keeps equal. `pmOnFail: error` in each `pnpm-workspace.yaml` makes any other pnpm fail with `ERR_PNPM_BAD_PM_VERSION`. Each lockfile records the pin under `packageManagerDependencies`.
- Installs are pnpm, never `npm ci`, `npm install` or corepack. `npm run <script>` and `npm test` still run scripts. In the root and `coordinator/`, `engines.npm: ">=999"` (an impossible range) with `engine-strict=true` in each `.npmrc` makes npm refuse `npm install` (bare or with a package) with `EBADENGINE` before it writes `package.json`, `node_modules` or a lockfile; `npm ci` fails for want of a lockfile. pnpm ignores both settings. `preinstall` is a second layer: it only matters if someone overrides `engine-strict`, and then it fails a bare `npm install` after `node_modules` exists. `coordinator/browser-tools/` has no guard. `scripts/pnpm-invariant.test.ts` runs real npm against copies of both manifests.
- The pnpm must be standalone, installed globally (`npm i -g pnpm@<pin>`) after `corepack disable pnpm`, so that `command -v pnpm` does not resolve to corepack's shim.
- Host check, on every account that runs setup (operator, factory workflow account, receiver runner account): `pnpm --version` equals the `packageManager` version, and `readlink "$(command -v pnpm)"` ends in `node_modules/pnpm/pnpm`, not `corepack/dist/pnpm.js`. A stale host pnpm shows as `ERR_PNPM_BAD_PM_VERSION` in setup output.
- Bump, as one change: install the new standalone pnpm on every host account above; edit `packageManager` in both `package.json` files; regenerate both lockfiles with the new pnpm (`pnpm install --lockfile-only`, and `pnpm --dir coordinator install --lockfile-only`); commit the three together. Land the host installs before the merge, because setup on a host still on the old pnpm fails from then on. The CI and mutation workflows install the pin themselves ([ci.md](../docs/ci.md#pnpm-in-ci)); the factory workflow does not.
- Side effect: disabling corepack's shim makes corepack-managed pnpm projects on that account use the standalone pnpm too.

## Commands

The deterministic fixture run needs no model, repository or GitHub. It runs scripted implementation, checks and review outcomes and ends `needs-human` with a recorded question:

```sh
node coordinator/cli.ts run --task coordinator/fixtures/human-question.json
```

Implement an issue. The issue's title, body and comments are fetched once and become the request; the repository needs a `.factory.json` ([target-repos.md](../docs/coordinator/target-repos.md)):

```sh
node coordinator/cli.ts run --issue 123 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

A direct `--issue` run also reports activity with the `agent:in-progress` label when it runs in the canonical state directory with writers. The label goes on the run's activity target: the source issue of a direct run, a manual task (`input.sourceIssue` or `--source-issue`) or a supported resume, and the reviewed pull request of a PR review. A run with no activity target prints a visible skip. See [issue-activity.md](../docs/coordinator/issue-activity.md) for what the label does and does not mean.

Run a local task file on an explicit branch (add `--no-writers` to `--issue` runs to skip all GitHub writes):

```sh
node coordinator/cli.ts run --task /path/to/task.json --runner sandcastle --repo /path/to/project \
  --branch factory/task-123 --model <model> --codex-home <codex-home>
```

Review an existing factory pull request (needs a `--task` file; see [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#reviewing-an-existing-factory-pull-request)):

```sh
node coordinator/cli.ts run --review-pr 45 --task /path/to/task.json --runner sandcastle --repo /path/to/project \
  --branch factory/review-45 --model <model> --codex-home <codex-home>
```

### Run as the factory user

The operator starts manual runs through `scripts/factory-as-user.sh`, never by running the coordinator under the operator's own account. The operator onboards a repository with `npm run onboard -- <owner/repo>` under their own account, not through the wrapper, which refuses `onboard` before it runs anything ([docs/onboarding.md](../docs/onboarding.md)): onboarding is operator-only (ADR 0016's amendment of 2026-12-20), and the factory user has only the App identity, which cannot set the dispatch secret, commit the forwarder workflow or read the Actions policy (ADR 0013).

The wrapper:

```sh
FACTORY_APP_KEY_FILE=<key path> FACTORY_APP_CLIENT_ID=<client ID> FACTORY_APP_SLUG=<slug> \
  scripts/factory-as-user.sh <run|explore|review> <owner/repo> [the command's own arguments]
```

- It runs `sudo -n -u factory` from the factory user's checkout of `relomy/software_factory` (`~factory/.local/share/software-factory/checkouts/relomy/software_factory`) and targets the factory user's checkout of `<owner/repo>` under the same `checkouts` directory, passed as `--repo`.
- All three environment settings are required for every command, because the refresh below uses them.
- Every coordinator command gets `--unattended` and the three App writer flags, taken from the three environment settings (a key path, a client ID and a slug, none of them a credential), so a manual run publishes as the App bot. The command's own arguments, including a subcommand such as `publish`, pass through. `--repo`, `--unattended`, `--writer-app-*` and `--no-writers` are refused, because the wrapper owns them.
- **Refresh.** The factory user has no `gh` login (ADR 0016) and the repository is private, so before any command, the wrapper fast-forwards that software_factory checkout with the App's installation token: `scripts/factory-checkout-refresh.ts`, run as the factory user, mints a token for `relomy/software_factory` from the same three settings and fetches `main` the way the forwarded receiver prepares a source checkout, except that it does not check the new commit's `.factory.json` (the running code predates the fast-forward, so it would judge the new config with the old validator; software_factory's config is still validated when it is a forwarded target). It refuses, and the wrapper then exits 1 with the reason and runs nothing, when the checkout has local changes, is off `main`, has another origin, or has a `main` that cannot be fast-forwarded (a local commit, a diverged history, a failed fetch). It never resets, stashes or discards anything, so an operator who edited the checkout fixes it by hand. It does not create the checkout: provisioning (factory_ops) clones it once. Install `relomy-factory` on `relomy/software_factory`, which the refresh needs. A checkout cloned before the refresh existed has no `scripts/factory-checkout-refresh.ts`, and the wrapper refuses to run anything until the checkout is updated once by hand to `main` (a `git pull --ff-only` there, with a credential for the private repository). Later runs refresh it themselves.
- Do not use the wrapper while a job is running: the refresh fast-forwards the coordinator checkout under the live run, which with per-repository leases is newly reachable for a run of another repository.
- It refuses a filesystem path, or anything else that is not `owner/repo`, before any `sudo` call. It runs nothing as the operator.
- `FACTORY_USER_HOME` overrides the factory user's home (default `/Users/factory`); tests use it.

### Review a factory pull request

Review an open factory pull request without a task file ([run-lifecycle.md](../docs/coordinator/run-lifecycle.md#reviewing-an-existing-factory-pull-request)):

```sh
node coordinator/cli.ts review --pr 45 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

`review` takes the same `--repo`, `--runner`, provider, model, auth, `--state-dir` and `--deadline-minutes` options as `run`; it takes no `--task`, `--source-issue`, `--branch`, `--no-writers` or resume option (`--replay` is its one read-only mode, below). It reviews any open same-repository PR on any branch (`--replay` also reviews a closed or merged one). Verified factory publications inherit their saved source association; unmarked PRs have none. Either way, the activity labels go on the reviewed pull request ([activity target](../docs/coordinator/issue-activity.md#entry-paths-and-the-activity-target)). Review pushes fixes with an expected-SHA guard and reports its verdict in a review comment. Human and delegate PR descriptions and draft status are preserved.

A review of an allowlisted repository can also drive a headless browser ([browser-validation.md](../docs/coordinator/browser-validation.md)); provision it once per host.

- **Identity comes from the saved run record, never from pull request text.** The pull request must be open and have its head in the same repository (not a fork). An unmarked pull request is eligible and runs with no source association; the activity labels still go on the pull request. When the pull request carries a factory marker (`software-factory-run:<task id>`), the marker locates a saved run record whose publication facts must verify the pull request: `publication.pullRequest.number` and `url` must name pull request 45 in the `--repo` origin, and `publication.branch` must equal both `factory/<task id>` and the pull request's current head branch. The saved head commit and base branch are not compared. The verified saved association is the review's source issue and wins over the body. Without one, the body's first same-repository closing reference (`Fixes #N`, `Fixes owner/name#N` or a full issue URL) names it; a reference to another repository, or to an issue that is missing or is a pull request, leaves the review with no source issue and says why. A saved association that cannot be read still fails the review, on purpose.
- **Refusals** (a closed or merged pull request, a fork, or a present factory marker that is malformed, ambiguous, missing its saved run record or publication, or otherwise unverifiable) name the reason and happen before the lease or any record exists: no `runId`, no ended-run summary ([Ended-run output](#ended-run-output)). `--replay` is the exception for a closed or merged pull request and for a marker with no saved run record (an unparseable one still refuses); a fork and an untrusted author are still refused. A replay under a session that is not the App's trusts `<FACTORY_APP_SLUG>[bot]` (type `Bot`, exact login) as the App's author when that variable is set ([review-replay.md](../docs/coordinator/review-replay.md)).
- **Each request is a new review.** It mints a fresh task id (`review-<pr>-<8 hex>`) and branch `factory/<that id>`, and never modifies the saved run's record, report or retained work. A review that ends unresolved is refused by managed admission like any other run until it is resolved.

**Replay.** `node coordinator/cli.ts review --pr <n> --repo <checkout> --replay [--head <sha>]` re-runs the whole review (the same model, sandbox, checks and gate) on a pull request's head and writes nothing to GitHub: no review comment, labels, lock, edit, draft conversion, ended-run report comment or push. It reads the pull request (`getPullRequest`, through a reader that has no write method), its diff and source issue. The head is the one `getPullRequest` returns (a merged pull request's at merge) unless `--head <sha>` (a full commit sha) names another; a commit the checkout lacks is fetched from `origin`, else from `refs/pull/<n>/head`, and a head that neither gives refuses the run naming the sha. The comparison base is still the merge-base of the head with the target branch. A closed or merged pull request is reviewed; a factory marker with no saved record in `--state-dir` is reviewed as an unmarked one (source issue from the body's closing reference, `factoryOwned: false`), while a saved record that contradicts the pull request, or that cannot be parsed, still refuses. `--replay` needs `--pr` and `--state-dir`, `--head` needs `--replay`. A reviewer's fix commit stays in the run's workspace and is recorded; the report is printed and kept in state. The run takes the usual lease in its `--state-dir`, so replays in separate state directories do not conflict, and its activity label is skipped (`skipReason: replay`). `--state-dir` is required, so a replay never writes to the canonical directory: give it a throwaway one.

### Update a pull request's branch

```sh
node coordinator/cli.ts update-branch --pr 45 --repo /path/to/project --runner sandcastle \
  --model <model> --codex-home <codex-home>
```

Merges the pull request's base into it with a merge commit, runs the target's setup and checks on the merge commit, and pushes it only if they pass. It accepts the pull requests `review --pr` accepts and refuses the rest with the same codes (exit 4). A head that already has the base ends with a comment. A conflict goes to one model phase that edits files; a model that is unsure, a guard that trips, failing checks or a rejected push end with nothing pushed, the question or reason in a comment and `agent:needs-attention` on the pull request. It never rebases, force-pushes or opens another branch. Details: [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#updating-a-pull-requests-branch).

Measure a change to the review against fixed pull requests with the [review replay](../docs/coordinator/review-replay.md).

Investigate an issue and post a report ([explore.md](../docs/coordinator/explore.md)):

```sh
node coordinator/cli.ts explore --repo /path/to/project --issue 133 --model <model> \
  --codex-home <codex-home>
```

Start Implement, Explore or Review from GitHub instead of a terminal with a request label; the receiver runs these same commands ([docs/forwarded-requests.md](../docs/forwarded-requests.md)). This repository's own **Factory dispatch** workflow still takes a manual dispatch ([docs/ci.md](../docs/ci.md#factory-requests), including how to recover after cancelling a run from Actions).

Inspect local state (read-only: no lease, no GitHub, no recovery):

```sh
node coordinator/cli.ts status [--state-dir <path>] [--task-id <id>] [--json]
```

The overview lists human handoffs and uncertain ownership first, then potentially in-flight tasks and recent outcomes (ten in the human view; `--json` lists all). An Explore record with a terminal termination but unresolved final-end evidence is flagged for attention when ownership is uncorroborated. `--task-id` shows detail with evidence paths and each recovery prerequisite assessed individually. A path's presence does not establish its integrity or recovery eligibility, and missing metadata or old activity does not prove a process is gone or stalled. Local human-action state can lag GitHub. `status` exits 0 for a complete inspection (including attention items and no matches), 1 for an incomplete one, 2 for invalid arguments.

The task deadline defaults to 15 minutes for `run` (`--deadline-minutes`). The per-command limit for setup and checks is `COMMAND_TIMEOUT_MS` in `sandcastle-runner/runner-settings.ts`.

`--provider` and `--model` name the model, with `codex` as the provider when
only `--model` is given. Explicit flags win and skip the allowlist; aliases pass
through unchanged. With neither flag, `run --issue` and `explore` read the
`Model:` entry of the request issue's provenance footer, after its author check,
and `run --issue`, `explore` and `review --pr` otherwise take the operation's
default (`model-allowlist.ts` holds the allowlist and the defaults; `review --pr`
reads no footer and inherits neither the implement run's selection nor the source
issue's footer). The footer is the issue body's last non-blank line,
with entries separated by a middle dot with a space on each side; the model
entry is exactly ``Model: `provider/model` ``. An unlisted, duplicate or
malformed entry refuses the request before model work, with no fallback;
`run --issue` and `explore` with writers also comment on the issue. Task-file
runs without `--review-pr` have no default and require `--model`.
See [ADR 0017](../docs/adr/0017-a-request-chooses-its-model-from-a-reviewed-allowlist.md).

The chosen provider's credential is required: `--codex-home` for Codex,
`--claude-token-file <private file>` for Claude. Both may be passed; beside an
explicit `--provider` the unused one is refused. Auth input is invocation-local
and is never saved as identity.
See [Claude provisioning and limitations](../docs/coordinator/claude.md). The fixture runner
is a testing adapter and cannot select a provider.

New run and Explore records save `executionConfig.modelSelection` with the
requested provider and model before model work, and
`executionConfig.modelSelectionSource` (`request footer` or `default for
<operation>`) when the flags named no model. The run and Explore reports show
both as `Requested model: <provider> / <model> (<source>)`. Every phase and every
resumed turn retain it. A fresh run, a retry,
Explore or PR-head review selects afresh and inherits no earlier run's
selection. On supported recovery, omitted provider/model flags use the saved
pair; matching flags are accepted and conflicting flags refuse before runner
creation. Other recovery identity/configuration gates still apply.

Resolved identity is optional metadata, separate from the requested alias.
Codex native session turn-context records can supply a model with session/path
provenance. Missing, unreadable, malformed, conflicting or multiple-model evidence
is unknown; session IDs, usage and advertised lists do not establish a model.
Each turn retains its observation, so an alias is never treated as a permanent
backend pin. Metadata does not affect result validation, repair or verdicts.

Legacy checks and Explore publication replay keep their existing gates without
requiring new model identity. Before review or correction, legacy model work
requires a recorded provider/model, or a recorded model plus a clean historical
coordinator revision whose runner blob is the known Codex-only baseline
(`bd5b0a8c01b071076765c0398393a7d2a9f75003`). Missing historical git objects,
unknown revisions, dirty historical code and `runner: sandcastle` alone cannot
prove a provider. Such work refuses with a new-run instruction; current flags
cannot supply missing history. No legacy configuration is rewritten, and the
coordinator revision gate is not relaxed. No crash model restart is added.

## Result schema

Every model phase but the two reviews hands its provider a JSON Schema for its final result; [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#continuation-after-a-missing-result) has the details.

The `conflict` phase's result is `{"result":"resolved","summary":"..."}` or `{"result":"needs-human","file":"...","question":"..."}`; both members of the second are required and non-blank. The phase makes no commit, so a moved head fails it. The members come from `CONFLICT_STOP_FIELDS` in `result-shape.ts`, which the schema and the shape check share.

## Pull request text and the correction turn

The model writes a `prTitle` and three plain strings, `prSummary`, `prEvidence` and `prMergeDanger`; the coordinator writes the pull request body around them, with the `## Summary`, `## Evidence` and `## Merge Danger` headings, so a body with a missing, extra or reordered heading cannot exist. A reviewer's commit carries the same three strings and no title; a pull request review gives them only when it corrects the factory's own text. The coordinator also normalizes what it safely can, and records it in the run: a multi-line title keeps its first line, and a leftover issue-closing directive line is stripped (closure comes only from the coordinator's own footer).

What it cannot fix (an empty field, a factory marker or template heading inside a field) goes back to the model once, in the same session, before anything is published: the **correction turn**. The same turn covers a result that is still invalid after the one Continuation, and an implementation or correction phase that committed but left the worktree dirty, where the model is given the paths to commit or remove. A phase may spend both, and neither counts against the task's three runs. If the correction turn fails too, the run ends `needs-human` with `invalid-pr-text` for the implementation's PR text, and `failed` (a factory fault, `invalid-pr-text` for a reviewer's body or `invalid-result`) otherwise. Details: [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#the-correction-turn).

## Ended-run output

`run`, `review` and `explore` print one JSON summary when an execution ends. Its `taskId` names the work; its `runId` (the [run ID](../GLOSSARY.md)) identifies the execution that just ended, the same id recorded for it in the saved state's `diagnosticsRunIds` and its `diagnostics/<task>/coordinator-lifecycle.jsonl`. A recovery of the same task prints a new `runId`. A command refused before an execution starts (a lease conflict, a task that already has a saved record, or a `review` request that fails validation) prints only the error, no summary and no `runId`: a saved record that does not name the invocation's run id belongs to another execution and is never printed as this one's result. The factory workflow's Actions summary greps the output for these two keys. The lifecycle's `run-started` event records which software_factory revision ran: `coordinatorCommit`, the full SHA of the checkout the coordinator runs from (not the target repository's `startingCommit`), and `coordinatorDirty`, `true` when that checkout has uncommitted changes and `false` when clean. When the coordinator is not in a git checkout or git is unavailable, `coordinatorCommit` is `"unknown"` and `coordinatorDirty` is `null`. Neither field carries a path or name. A Review forwarded by the receiver also records `actionsRun`, `{ id, attempt }`: the receiver's GitHub Actions run ID and attempt (`GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`, passed as `--actions-run-id` and `--actions-run-attempt`), both positive safe integers as JSON numbers, so a dashboard can match the run to its diagnostics folder. A retry keeps the ID and has its own attempt. The field is omitted when either value is absent or invalid, as in a local Review. `checkTimeout` is `null` unless the last check attempt hit the per-check limit; then it holds `check` (the check's name, such as `check-02`) and `message`, the sentence the report's Verified facts also show: the check, its command, the limit and the later checks skipped. A timeout still ends the run `failed` (exit 1).

While a model phase runs, its `diagnostics/<task>/` folder holds `<task>-<phase>-<n>.raw.log`, a readable rendering of the agent's output without tool results, and `<task>-<phase>-<n>.stream.jsonl` (`-continuation` and `-correction` turns have their own), the agent's `stream-json` lines appended as they arrive, one per line, tool calls and their results included, and for Claude phases thinking summaries ([Claude](../docs/coordinator/claude.md)). It exists so a live viewer can show a phase before its session transcript is copied to `claude-sessions/`; nothing reads it for evidence. Each file is capped at 16 MiB: past that the stream stops and the file ends with `{"type":"stream-cut","reason":"size-cap"}`. A write failure prints `Could not write the agent stream diagnostics: ...` once, stops that file's stream and never fails the phase. It is made private (`0600`) at phase cleanup like the rest of the folder. `.events.jsonl` names the setup command event logs instead.

Beside the lifecycle file, each run writes a private (`0600`) machine-readable summary, `diagnostics/<task>/run-summary-<runId>.json`, after `run-ended` (an Explore run writes `diagnostics/<explore id>/run-summary-<runId>.json`, and an `update-branch` run `diagnostics/update-branch-<n>-<hex>/run-summary-<runId>.json`, its run id with a random suffix, with no lifecycle file beside it). It is keyed by run id, so a rerun of the same task leaves earlier runs' summaries in place. Writing it is best effort: a failure goes to the same error path as lifecycle writes and never changes the run's outcome or exit code. It is written on failed and aborted ends too, and a run refused at admission writes one with no phases and a `null` outcome. An Explore run that fails or is aborted after its execution began writes an `explore` entry marked `incomplete`; one that failed before then has no phase entry. It stays in the diagnostics folder and is published nowhere. The summary is read by tools outside the coordinator (a local status dashboard lists recent runs from it), so its fields are an interface (a `review --replay` run adds `replay: true`, and `replayHead` when `--head` was given, to this summary and to its run record; a normal run has neither): renaming or removing a field, or changing the shape of a value, bumps `schemaVersion`; adding a field does not. Fields: `schemaVersion` (an integer, `1` now); `runId`; `target`, `{ repo, number }`: the repository in its canonical case (as the checkout's `origin` names it, not the lower-cased diagnostics folder form) and the number of the issue an Implement or Explore run works on or the pull request a Review reviews or `update-branch` updates, `null` for a run with no source issue (a task file that names none). A source issue in a repository other than the checkout's is named in lower case, because only the lower-cased form is recorded and the canonical case would need a GitHub lookup. The run record (`run-record.ts`) calls the same facts `operation` and `target.repository` where the summary uses `repo`: they are the same facts under two names. `operation`, `implement`, `review`, `explore` or `update-branch`, set from the request even for a run refused at admission that has no phases; `coordinatorCommit` and `coordinatorDirty`, the values `run-started` recorded; `outcome`, the run-end category (`readRunOutcome` for an Implement run; Explore's `investigationOutcome`, `terminationReason` and `publicationStatus`; `{ "status": <outcome> }` for an `update-branch` run, the outcome being one of `up-to-date`, `updated`, `needs-human`, `checks-failed` and `push-rejected`, and a run stopped by a signal or the deadline `needs-human`, with `null` for one that failed before it had an outcome; a refused request writes no summary); and `phases`, one entry per attempt of `implementation`, `review`, `correction`, `continuation` (a resumed phase's later sessions) and `explore`; an `update-branch` run has one `merge` entry, from the run's start to its end (it covers the conflict phase), with no sessions, `usage` `null` and no `modelCommands`, because the conflict phase's model and tokens are not exposed to the run, and none for a run that ended before it had an outcome. Each entry has `kind`, `attempt`, `startedAt` and `endedAt` (the coordinator's own phase boundaries), `incomplete` (no end time, an error or no submitted result), `sessions` (transcript paths relative to the diagnostics folder), `sessionStatus` (`ok`, `partial` or `unavailable`: an unreadable session is never a dropped entry), `toolCalls` (Claude calls counted by tool name, `{}` when the model made none; `null` when no session was counted) with `toolCallsUnavailable` (`codex`: Codex sessions are not counted, so an all-Codex phase reports `null` rather than `{}`, and a phase mixing Claude and Codex sessions counts only the Claude calls; `session-unavailable`; `no-session`; otherwise `null`), `modelCommands` (the `ModelCommandsRecord` of each session, with exit codes and usage; a command's text is kept as the #70 record has it and may contain host paths), `usage` (the sessions' summed token usage, `null` when any session gave none) and `submissions`, read from the phase's session transcripts, never from the runner's rebuilt result: `{ available: true, attempts }`, one attempt per Claude `StructuredOutput` call (or per Codex session's final structured message) in order, each `{ session, submitted, status, error? }`. `submitted` is value-identical to what the model sent, parsed from the transcript (wrapper and `null` fields kept; it is parsed and re-serialised, not the original bytes; a Codex message is parsed from its text, or kept as text when it is not JSON); `status` is `accepted` or `rejected` (the tool result was an error, and `error` is the text the model was shown) or `unanswered` when the transcript has no outcome for the call. Codex sessions carry no acceptance signal, so their attempts have `status: null`. A transcript line that cannot be parsed (a cut-off write) is counted in `unparsableLines`, present only when above zero, and the phase's `sessionStatus` is `partial`: the attempts may be incomplete. A phase whose transcript cannot be read records `{ available: false, reason }` (`no-session`, `session-unavailable` or `session-unreadable`). `incomplete` still follows the saved submitted result, which the run's private saved state keeps so a resumed run has it; that copy is not size-capped, like the normalized result beside it, and is not written to the summary.

## Exit codes

The exit code of every way a run can end, and the Actions job conclusion that follows from it (any non-zero exit is `failure`, except that under the receiver an exit 3 whose stop category is `human-question` is `success` with a warning), is in [docs/coordinator/run-ends.md](../docs/coordinator/run-ends.md). The `status` string in the JSON summary is the source of truth; `exitCodeOf` in `coordinator/run-outcome-read.ts` maps its run outcome, and `coordinator/run-ends.test.ts` checks the table against it. `explore` exits 0 or 1 ([explore.md](../docs/coordinator/explore.md#outcome-and-exit-code)).

## Ended-run report layout

An Implement or Review ended-run report comment has one layout for every end status (`human-review`, `needs-human`, `failed`, `checks-failed`, a timeout):

1. The factory marker, then **Outcome**, **Your action**, **Links** and **Checks and review**, in that order. A repository check that reached its time limit is named in **Outcome**, and a run that SIGINT or SIGTERM stopped reads as cancelled there ([A cancelled run](../docs/coordinator/run-ends.md#a-cancelled-run)). A ready pull request can be merged once any CI is green. **Links** shows the pull request and the Actions run when known. **Checks and review** refers to factory checks and counts the items shown in the open in the review comment. When the checks passed it names the run's configured check commands in code spans, the first six with "and N more" for the rest and each cut at 80 characters; a run saved without the list names none. `Verified facts` lists every configured command in full.
2. A question, blocker or held review adds up to three bullets after the four lines. Held reviews list the unresolved required findings. Each bullet fits on one line of at most 300 characters, with host paths redacted and markers, HTML, code fences and mentions made inert. An overflow line gives the number of additional items in `What happened`, which keeps the full text. A ready run adds, in the same form, up to three of the items **Checks and review** counts as "to check before merging", in the review comment's order; `What happened` lists all of them, one inert line each. An implement run that reached its deadline with commits left on its task branch lists them in the same form, after an **Outcome** that gives their count and whether they were pushed to the draft pull request; `Verified facts` names their branch, ref and workspace and says they have not passed the final checks or the hook gate, and the run record keeps them as `unpushedCommits`. Other endings, and a ready run with nothing to check, lead with just the four summary lines. A publication that needs operator attention keeps its own short report, without the saved error, the items or the review link, unless a signal stopped the run, which then reads as cancelled in the ordinary layout.
3. Collapsed sections, each a `<details>`: `Run` (the retry lines and the run heading), `What happened`, `Summaries` (the implementation summary, a link to the posted review comment when its address is known or the review text otherwise, choices and any uncommitted edits), `Verified facts`, `Phases recorded`, `Model commands`, `Model selection` and, last, `Run record`.

The model observations in `Model selection` keep their session identity but not the host path of the session. Host paths appear only inside a collapsed section.

The `Run` section ends with two lines from the run record, rendered by `run-comment.ts`. The first is `Queue wait: 45m 0s · Run time: 12m 34s` (#1072): the time from the request label to the coordinator's start, then from there to the run's recorded end (`not recorded` for a time the record does not have). The second is a token line, `Tokens: 1.2M in (980k cached) · 45k out · peak context 140k` (`Tokens: not reported` when no session gave usage), from the record's `cost` (#1084). Input counts cached and uncached prompt tokens.

Mentions in model-written prose (#1402, `mentions.ts`): `neutralizeMentions` puts a zero-width space after an `@` that GitHub could read as a mention (`@name`, `@org/team`, `@types/node`, `@media`) in the prose of run reports and status explanations, review comments, the standards review, inline review comments, update-branch comments, Explore reports and candidate issue bodies, pull request bodies and the screenshot gap reason. It leaves unchanged: fenced blocks and matched code spans (a lone backtick starts no span), email addresses, URLs, autolinks, Markdown link destinations and reference definitions, hidden markers, run-record JSON, the title of an issue or pull request, and the factory's commit messages. `plainCommentLine` and fenced command text make mentions inert on their own. Applying it twice gives the same text. It is separate from `neutralizeMarkers`, and it runs where the text is rendered, not in `coordinator/gh/`, which carries finished bodies. A squash message GitHub copies from a pull request body may carry the character.

`Model commands` (#70, `model-commands.ts`, laid out by `run-comment.ts`) counts every shell command the model ran, Claude `Bash` calls and Codex command executions, and lists the first five failing commands with their exit code or error flag. Each turn's native session file is read line by line, with no size limit and no allow-list; the commands and the session path are saved in the phase's history entry, and the path is never published. A session that cannot be found or read, or whose later turn ended without returning, is recorded as unavailable and the section says so. A Claude session's subagent commands are included only when their transcripts sit in the `<session>/subagents/` directory beside the session file; a subagent transcript elsewhere is not read. Command text is cut at 1000 characters, shown on one line in a fenced block, with host paths, markers, `<details>` tags and mentions made inert.

An Explore report leads with its verdict, one-line reason and key points (an architecture review, which has none, leads with its heading). The run header, the model selection, the full write-up and the run record follow, each collapsed. The run header has the same time and token lines as the other reports.

## Run record

Every Implement, Review, Explore and `update-branch` run that ends composes one **run record** (`schema` 2, `coordinator/run-record.ts`). An Implement, Review or Explore run other than a review replay puts it in a fenced JSON block in the last collapsed `Run record` section of the ended-run report comment (the Explore report comment for Explore). Those runs, replays included, also give it as the `runRecord` of the JSON summary. An `update-branch` run posts no record and prints no JSON summary: its record goes only to the Actions job output, which only the receiver sets. `parseRunComment` (`coordinator/run-comment.ts`, which also renders the comment layout for both report writers) reads exactly one factory-written record, only from the end of the comment: bare at the end or inside the final `</details>`; a block anywhere else is not read. The factory_ops receiver exposes it as a job output (relomy/factory_ops#148); this repository's workflow has none. The marker is `software-factory-run-record:<run id>`. It is composed from the saved record only, so the operator can read what a run did without Actions logs. Fields: `schema`, `operation`, `target` (repository and number), `runId`, `taskId`, `runNumber`, `status` (and for Explore the outcome and termination reason), `stopCategory`, `review` (the review gate's saved counts: required findings unresolved, optional findings declined, `inferred` criteria deferred, `tested` criteria downgraded, `inferred` criteria without a named barrier, whether every criterion is `inferred` with no fix, whether the review read no test files over a diff that has some, and whether the gate held the pull request, and each fixed finding's severity and **Mistake type**, each `null` when not recorded and the whole list `null` in a record saved before it was kept; `unknown` for an unreadable review), `pullRequest`, `queuedSeconds` (from the request label being added, read from the event the forwarder named, to the coordinator starting the run; null when no label event applies, as in the automatic Review after an Implement run, or it could not be read), `runSeconds` (from that same start to the run's recorded end, before its report is posted and its workspace cleaned up), both whole seconds and null for `update-branch`, per-phase name, attempt, seconds and, for a phase resumed for one, `correctionTurn` (its cause), `startingRevision`, `modelRequested`, `modelResolved`, `cost` (below), `automaticRetries` and `workspace` (`fresh` when the run created its task worktree, `reused` when it opened one an earlier attempt left, null when unrecorded). An `update-branch` record also has `updateBranch`, with `conflictResolved` and `outcome` ([run-ends.md](../docs/coordinator/run-ends.md#update-branch-ends)). A review replay writes nothing to GitHub; its record has `replay: true` and, when `--head` named a commit, `replayHead`. A retry's report carries its own record and earlier ones stay unchanged. Failing to write a record never changes the run's outcome or exit code.

It holds closed values only, each a number, a boolean or a string that matched a closed pattern (no model text, error string, path or check output), and names a `stopCategory`: `completed`, `human-question`, `factory-fault`, `check-failure`, `infra-auth`, `timeout` or `refusal` (GLOSSARY.md, [Stop category](../GLOSSARY.md)). A run that ends before the engine saves a record (a refusal, a 403, a crash) still gets a record from the CLI entry point (a `GITHUB_OUTPUT` line only where the receiver sets `FACTORY_ACTIONS_SUMMARY=1`), with the stop category from the error's closed code or the exit code above. `cost` is `{ run, phases }`: input, output, cache-read and cache-write tokens and peak context (the largest single-turn prompt) per phase, and `run` summed over the phases that reported (peak context is the largest). A phase whose session could not be read in full or gave no usage, or which had a later turn that ended without returning (it threw, or the deadline cut it off), is `not-reported`, never 0 and never a partial total. Claude usage is read from each assistant message once by message ID across the session and its subagent transcripts; Codex usage is the rollout's largest cumulative `token_count`, with its cached input split out and no cache-write figure (0). There is no dollar figure: the factory runs on a subscription.

## Fixtures factory_ops reads

factory_ops reads text this repository writes and compares its own copy of these fixtures with `main`. A change to any of them needs a matching change to its readers in factory_ops:

- `coordinator/fixtures/run-comment/*.txt`: the run comments, and in `review-comment-*.txt` the pull request review comment (`review-comment-body.ts`): its marker, "Handoff tier" line and "Check before merging" block.
- `coordinator/fixtures/written-format/candidate-issue.txt`: a candidate issue, ending with the footer `Proposed by Explore run <run> from architecture review #<n>` (`explore/candidate-filing.ts`).
- `coordinator/fixtures/written-format/stream-cut.jsonl`: an agent stream cut at its size limit, ending with the `CUT_MARKER` line (`sandcastle-runner/agent-stream-log.ts`).

`coordinator/explore-candidate-filing.test.ts`, `coordinator/sandcastle-runner-agent-stream.test.ts`, `coordinator/run-comment.test.ts` and `coordinator/review-comment-body-golden.test.ts` fail when a writer's output no longer matches its fixture. `UPDATE_GOLDEN=1` rewrites them.

## State directory and lease

State, evidence and the run leases live in `~/.local/share/software-factory/coordinator/` by default; `--state-dir <path>` selects a separate coordination domain. The lease is per repository: a run for `owner/name` takes `repo-lease.<owner>+<name>.lock` (the name in lower case; task id, pid, acquire time), so a second run for the same repository is refused, and runs for different repositories can hold leases together, because admission refuses a run only for an unresolved record of its own repository, or one whose repository cannot be read. A run with no repository (a local run with no source issue), `prune` and `abandon` take `active-task.lock`, the whole-directory lease: while it exists no repository lease can be taken, and while any repository lease exists it cannot be taken. Each kind creates its own file first, then looks for the other kind, and gives its own up if it finds one. When a whole-directory run and a repository run start together, the whole-directory run wins: the repository run gives its file up at once, and the whole-directory run waits up to 50 ms for a repository lease to go before it refuses. A lease kept after `cleanupError` blocks only its own repository (and the whole-directory lease). `status` lists every lease it finds. A repository lease it cannot read leaves only that repository's tasks (and any task whose repository is not saved) marked incomplete; an unreadable `active-task.lock` marks every task. Before rolling back to a coordinator that predates repository leases, remove every lease file (`status` lists them) with nothing running: the older code does not see `repo-lease.*.lock`, so it would take `active-task.lock` beside a live repository lease.

A crash or uncertain cleanup leaves the lock in place on purpose. Verify that the previous execution **and all its children** stopped before manually removing it. Coordinator PID absence, terminal saved status, a kill request and an empty original process group do not establish that fact: descendants can detach. Keep launches and competing recovery quiet during inspection. Retain the run repository, state and evidence. Clearing a lock does not resolve the saved running record it belonged to: a managed `--issue` run in the canonical directory is refused while another unresolved record of the same repository exists there ([issue-activity.md](../docs/coordinator/issue-activity.md#admission-and-unresolved-work)). Evidence files are owner-only and are never deleted automatically ([sandbox-boundaries.md](../docs/coordinator/sandbox-boundaries.md#result-evidence)).

Execution cleanup has a separate 30-second bound after success, error or cancellation, reusing Explore's existing cleanup/publication window. Native shutdown requests an immediate kill; this window allows child-close notification and filesystem cleanup without waiting another five-minute command or ten-minute model turn. Expiry retains exclusion; it never establishes termination. Repeated cleanup shares the original outcome, so a later native no-op cannot erase uncertainty. The lock and saved record retain `cleanupError`; saved execution/publication recovery with that error is refused. After independently verifying termination, retain the old evidence and start a new run.

**Native limitation (#162):** Sandcastle 0.18.0 performs best-effort process-group cleanup; a credential-free probe (`node coordinator/termination-seatbelt-probe.ts`) demonstrates a detached child surviving successful close. Successful close permits normal completion and lease release, but does not prove descendant termination. Task workspaces, baselines and runner-owned temporary material are retained. Sandcastle removes its private sandbox directories inside close, and session capture or deletion can race a surviving writer. The original stronger termination and deletion-order guarantee is not satisfied. Actual close failures and timeouts retain exclusion and prevent Explore publication. See [ADR 0008](../docs/adr/0008-native-cleanup.md).

## Abandoning a stranded execution

`abandon` records that an operator retired one saved engine or Explore execution. It is purely local: it needs no GitHub credential and works in any `--state-dir`. It starts no model, runner or reporter, publishes nothing, writes no label, deletes no repository, evidence or cleanup storage, and terminates no process. Use it after you have decided that supported recovery is not wanted or not possible.

1. Inspect: `node coordinator/cli.ts status --state-dir <path> --task-id <id>` shows the saved outcome, the lease, the run id, and the record's `Content digest`. Saved status and lock absence are not proof that the coordinator or its descendants (sandbox, model, checks processes) stopped.
2. Stop the descendants yourself and keep launches and any competing recovery quiet.
3. If a lease file (`active-task.lock` or `repo-lease.*.lock`, as `status` lists) is left over, read its owner and remove it by hand only when you are sure nothing holds it. `abandon` never removes or takes over a lease, and waits only for one `prune` holds (up to 10 minutes): any other existing lease, including a stale or malformed one, refuses it (after at most 50 ms spent letting a racing run give its lease up, or about a second for a file that cannot be read yet).
4. Choose: supported recovery (`--resume-checks`) where it applies, otherwise abandon. `explore publish` only publishes a retained Explore report; it never resolves a stranded execution.
5. Copy the suggested command from `status`, replace its reason placeholder, and run it. Optionally supply `--evidence <reference>`; JSON status exposes the command and argument list as `suggestedAbandon`.

```sh
node coordinator/cli.ts abandon --state-dir <path> --task-id <id> \
  --reason "<why this execution is being retired>" \
  [--evidence "<where you recorded the inspection>"] \
  --attest-stopped --expected-digest <Content digest from status> \
  [--expected-run-id <run id from status, required when status shows one>]
```

`--attest-stopped` states that the selected coordinator and its descendant and sandbox work stopped. The command takes the whole-directory lease (`active-task.lock`), so it is refused while any lease exists (one `prune` holds is waited for first, up to 10 minutes), reloads the record, and refuses if its digest or recorded run identity changed since you inspected it, or if it was already abandoned. Other unresolved records in the directory do not block it. Save is atomic: it either records the decision with the end facts or fails with the prior record intact, and the lease is always released.

What it records and preserves:

- One `operator-abandoned` event in the record's `events`: reason, time, execution identity, prior outcome and phase, prior errors, your attestation and any supplied evidence reference. It is the authoritative operator decision, not a new status.
- A `running` engine record becomes the existing `failed` (finished phase and time set, the prior phase kept as `failedPhase`, an error naming the operator abandonment). Every other engine outcome (`failed`, `checks-failed`, `needs-human`, `human-review`, ...) keeps its status, error, finish time, findings and report.
- An Explore record with no `terminationReason` becomes `interrupted`; every non-null reason is unchanged. `endedAt` records your decision time, set only if absent.
- All phase history (including unfinished started entries), repositories, heads, work, reports, publication facts and diagnostics stay. The recorded end time is the decision time, not when processes stopped, and no cleanup or publication success is implied.

An abandoned engine attempt is refused by both resume paths and by `classifyRecovery`. A saved Explore report can still be published with `explore publish`; that never restarts investigation, clears the abandonment or creates a new attempt. `status` shows the decision beside the original outcome. Abandonment does not touch labels: remove a stale label afterwards by hand ([Removing a stale activity label](#removing-a-stale-activity-label)). For a legacy Explore record that blocks managed admission, abandonment is also the one-time cleanup: an abandoned Explore record with trustworthy evidence counts as resolved for admission, without implying cleanup happened.

## Pruning retained run storage

`runtime/` and `cache/` grow without bound: each run keeps a run repository with its dependency output. `prune` is the operator's cleanup ([ADR 0006](../docs/adr/0006-independent-run-repository-no-source-fallback.md)); only a published engine run's or a successfully finished Explore run's regenerable dependency output and its `cache/<task>` are removed automatically, when it ends; `prune` also removes an unsuccessful run's dependency output and cache, and a successful run's `agent-*` and `check-*` temp folders, five days after the run ended (see **Age rules** below) (#1154, #1333: `cleanUpRun` for an engine run and `finalizeExplore` for an Explore run call `pruneFinishedRun`, which runs `prune`'s selection and removal for that one run, after the execution closes and under the lease; a failed removal is one line on stderr and changes nothing else). Retained run repositories and their `.git` are never deleted automatically; `prune --clean-checkouts` deletes only working files a repository holds (see **Cleaning old checkouts** below). It is purely local: no GitHub credential, model or runner, and it works in any `--state-dir`.

```bash
node coordinator/cli.ts prune [--state-dir <path>] [--dry-run] [--clean-checkouts] [--wait <seconds>]
```

It takes the whole-directory lease (`active-task.lock`) under the owner `prune` and releases it when done. Any existing lease, repository or whole-directory (a running task, an `abandon`, or one retained after a failed close with `cleanupError`) refuses the command, names the owner and the lease it found, and removes nothing. With `--wait <seconds>` (a positive whole number) `prune` instead looks for the lease once a second for that long, so a busy factory does not starve a daily job; a lease it does not get in time is refused as above, and a lease retained with a `cleanupError` is refused at once, since its holder never releases it. In the other direction, a run (or `abandon`, or an Explore run) that finds the lease held by `prune` waits for it, up to 10 minutes, and proceeds once `prune` releases it; past that, or for a lease any other task holds, it is refused as before. An interrupt (`SIGINT`, `SIGTERM`) stops the removals after the path being removed and releases the lease. The report is still printed: the interrupted run is `partly pruned`, the runs not reached are `skipped: interrupted`, the summary and the freed-bytes figure follow, and the exit code is non-zero.

**Selection.** A run is a saved record (`<task>.json` or `archive/<task>/<runId>.json`); its directory holds the record's `runRepository.repositoryPath`. A directory under `runtime/` that no record names is reported as `skipped: no record` and never touched. A run's dependency output goes at the end of the run, and in `prune`, when all of these hold, and the first that fails is its skip reason. They are the rules for a run that ended well: `prune` selects an unsuccessful run by the **Age rules** below instead, and a successful run's temp folders by theirs.

1. Its status is `human-review` or the legacy `published`; an Explore record has no status and is judged by rule 3 instead. `running`, `needs-human`, `checks-failed`, `failed`, `triage`, `readiness-complete` and an unrecognized status are skipped by name here (`prune` selects `needs-human`, `checks-failed` and `failed` by age under the Age rules). A `human-review` record is also skipped while its publication recovery is eligible or `publicationNeedsAttention` is set.
2. It has no `cleanupError`. An `operatorAbandonment` alone does not skip it.
3. It is published: `publication.pullRequest` is recorded and `publication.commit` equals `runRepository.currentHead`. A `--review-pr` record is skipped as unpublished here (a review run that ended `human-review` still loses its temp folders under the Age rules). An Explore record has no pull request or engine status; it counts as successfully finished, and is selected like a published engine run, only with a `finalEndedAt` that parses (a legacy record without one is not finished), `terminationReason` `normal` (an inconclusive investigation still ends normally), no `cleanupError`, `repositoryError` or `error`, and `publication.status` `published`. Any other Explore record keeps everything and is skipped as `Explore run has not finished`, `Explore run ended <reason>`, `Explore run has a cleanup error` (or repository error, or error) or `Explore report is not published`. A finished Explore run is also pruned automatically when it ends, under its lease.
4. It is clean: `git status --porcelain` (ignored files excluded) is empty in the run repository and every worktree `git worktree list --porcelain` reports, and the task ref points at `runRepository.currentHead`. A git failure skips the run. (An unsuccessful run, below, is not required to be clean; a worktree git cannot read as its own checkout of the run repository, such as one whose `.git` file is missing or points at another repository, or outside the run directory, still skips it.) A run that cannot be judged for any other reason, such as an unreadable directory, is skipped as `error: <message>`, never as dirty and never pruned.

**Disk first.** `prune` looks on disk before it asks git about a run that passes rules 1 to 3 or is selected by age. When the run directory, its worktrees included, holds nothing with the name of a dependency directory outside the kept folders (**What is removed** below), and none of its tasks has a `cache/<task>` or `inputs/<task id>/` folder, git's answer cannot change what selection removes: git is not asked, and the run is reported as `skipped: nothing to remove`, whether or not it is clean (or as `pruned`, with their paths, when it loses `tmp/agent-*` or `tmp/check-*` entries under the **Age rules** below). Such a run was not judged clean, so it holds its tasks' cache and inputs folders like a skipped run if they appear later in the same prune. Anything found, a folder that cannot be read, a missing `repository/.git` or a record that holds the task's cache leaves the run to git as above. The disk is read afresh on every prune and nothing is saved. The end-of-run cleanup always asks git.

**Age rules.** One cutoff, 5 days, counted from when the run ended: `finishedAt` of an engine or review record, `finalEndedAt` of an Explore record; a run directory several records name uses the latest. A record with no usable end time skips the run (`no usable end time`; for the temp folders, `<run dir> tmp skipped: no usable end time`). An Explore record counts as ended once it has a `terminationReason`, so one that ended without a parsable `finalEndedAt` is skipped this way too, while one with no `terminationReason` yet is still running and stays `Explore run has not finished`. File modification times are not used, and neither rule runs at the end of a run.

- **Unsuccessful runs.** A `failed`, `checks-failed` or `needs-human` run (a review run included) and an Explore run that ended without finishing successfully lose their dependency directories and `cache/<task>`, together, once they are older than the cutoff; one not yet older is skipped (`<reason>; ended 5 days ago or less`) and holds its task's cache and the dependency directories of the task's other runs, as does one with no usable end time, whether or not there is a cache or the record names a run directory (`cache held back: <task>: a record ended unsuccessfully ...`). Uncommitted work or a moved task ref does not skip the run: only ignored paths with nothing tracked beneath go, so modified and untracked files stay. The run is held (never pruned) while it has a `cleanupError`, eligible publication recovery, a `running` record or an unreadable record, and while `--resume-checks` can accept it: a `checks-failed` or interrupted record of a task-file run (`run --task`). An `--issue` run (task id equal to `issueTaskId` of its saved source association) recovers by Retry in a new run directory, and a review run cannot be resumed, so neither is held; a record that cannot be classified keeps the hold. Their tasks' `inputs/` folders stay.
- **Successful runs.** A published engine run, a review run that ended `human-review` and a successfully finished Explore run older than the cutoff also lose the `agent-*` and `check-*` entries directly under `runtime/<run>/tmp`; other entries of `tmp/` stay, a symlink is unlinked, never followed, and a `tmp/` that is itself a link is left alone. A review run is selected for this although its dependency directories stay (it is skipped as unpublished).

`--dry-run` lists the paths of both rules. The cache hold above applies to the unsuccessful rule in `prune` only: the end-of-run removal keeps its own rule, where a retry-eligible end does not hold the cache.

**What is removed.** Only directories named `node_modules`, `.venv`, `__pycache__`, `dist`, `.pytest_cache` or `.ruff_cache` in the run repository and its worktrees, and only when git ignores them, tracks nothing beneath, no `.git` entry (in any letter case) lies inside them, they and every directory inside them can be listed, and the directory that contains them is writable (git's tracked paths are matched ignoring case); `cache/<task>` as a whole, and `inputs/<task id>/` (see **Inputs** below). A directory that holds a `.git` entry, one that cannot be listed and so may hold one, or a read-only parent of a dependency directory (prune does not change a parent) skips its whole run (`<path> holds a git repository`, `<path> cannot be listed` or `<parent> is read-only, so <path> cannot be removed`, or for a run whose temp folders still go, `<run dir> dependency directories skipped: ...`), so its dependency directories and its task's cache all stay. A directory below a checkout that has its own `.git` entry (another worktree or a nested repository) is not walked as part of that checkout, and a worktree under a kept folder such as `tmp/` loses nothing as a worktree (a successful run's `tmp/agent-*` and `tmp/check-*` still go whole). Each path is checked with `lstat` and a real-path containment test; a symlink is unlinked, never followed, and removal never crosses a filesystem boundary. A kept run stays kept on every later prune: `prune` prints the reason and exits 0, and the end-of-run cleanup prints `Kept run output of <run dir>: <reason>` on stderr. The line names what releases it: for a directory that cannot be listed, check it for work worth keeping, then `chmod u+rwx <directory>`; for a repository inside, check it for work worth keeping, then move or remove it; for a read-only parent, restore its write permission yourself (prune does not). The next prune then takes the run. A real directory inside a selected path that is about to be emptied is first given its owner's read, write and search permission, so a read-only leftover does not fail the run (a directory that then stays gets its old mode back); `--dry-run` changes no mode, and a directory still not removable, such as one of another user, is reported and the run is `partly pruned` with a non-zero exit. Everything else stays (with `--clean-checkouts`, also see **Cleaning old checkouts** below): the rest of `inputs/`, `repository/.git`, every other tracked or untracked file, `explore-evidence/`, `explore-drafts/`, `tmp/` (except the `agent-*` and `check-*` entries of an ended successful run, above), `xdg-runtime/`, `diagnostics/`, records and `archive/`.

**Cleaning old checkouts.** `prune --clean-checkouts` (off by default; the daily job does not pass it until the owner has approved a `--dry-run` on the host; the end-of-run cleanup never cleans) deletes from `runtime/<run>/repository/`, and from the run's own worktrees under it (see **Worktrees** below), the working files the repository can give back. `.git` is never touched. A run qualifies when every record naming its directory is a successful end (the rules of **Selection**: a published engine run, a review run that ended `human-review`, a finished Explore run), the latest ended more than 5 days ago, every record of its tasks can be read, and nothing is running, resumable or recoverable. Anything else is left, with the reason on its own line, `<run dir> checkout kept: <reason>`. Three things go:

- _Tracked files._ A regular file tracked at that path in `HEAD`, whose raw bytes and executable bit match, with the object present, readable and matching its name in this repository. The bytes are hashed; `git status` is not asked, so no setting, filter or line-ending rule hides a difference. A file also stays when the index does not hold the same entry or flags it skip-worktree or assume-unchanged, when it has a second hard link, when a folder above it is a link or holds a `.git` entry, when the disk spells a name otherwise than git does, and when it is a `.gitignore` (so a later prune still sees what the checkout ignores).
- _.NET build output._ A `bin` or `obj` folder beside a `.csproj`, `.fsproj` or `.vbproj`, ignored by git, with nothing tracked beneath, every folder inside readable, no repository inside (a `.git` entry, or a folder holding `HEAD` and `objects`, which may be a bare repository) and no `.env` or `.env.*` file inside.
- _Folders left empty_ by these deletions.

**Worktrees.** A linked worktree of the run repository is cleaned by the same rules, judged by its own `HEAD` and index, only when it lies directly under `.sandcastle/worktrees/`, is registered in `.git/worktrees/`, is not locked, and the links match both ways: its `.git` file names the entry, and the entry's `gitdir` and `commondir` name that file and the repository's `.git`, with no link on the way. Any other worktree there keeps everything, with its own line, `<run dir> checkout worktree kept: <path>: <reason>`; the main copy and the other worktrees are still cleaned. Its `.git` file and admin entry stay, and the main copy deletes nothing below `.sandcastle/worktrees/`. Run the two commands for restoring files (below) in the worktree to restore its files.

Everything else stays: untracked and ignored files (`.env` included), edited files, symlinks, submodules, nested repositories, worktrees anywhere else, and everything outside `repository/`. A checkout that is not its own complete repository (a linked `.git` or object store, objects borrowed through alternates, a work tree set elsewhere) keeps everything. Git is read as everywhere else in `prune`: no optional locks, no fsmonitor, no filters, no lazy fetch, so nothing the checkout configures runs, and each call has a time limit (5 minutes) after which its checkout is kept. `git cat-file blob HEAD:<path>` in the copy a file was deleted from gives the exact bytes of a deleted tracked file; `git checkout-index --all` brings them all back, but not byte for byte under a conversion (`eol=crlf`, `core.autocrlf`, `ident`, a smudge filter, `working-tree-encoding`) or for paths that differ only in case.

`--dry-run` writes nothing and prints `<run dir> checkout would clean: N files (B bytes), M files left` for each checkout, its worktrees counted in (a file's bytes once), and `checkouts: would clean N, kept K, failed F, nothing to delete G`; the bytes are part of the one `would free about` total. Before the first deletion, `prune` writes `runtime/<run>/checkout-cleaned.json`, `{"cleanedAt": ..., "worktrees": [...]}`, naming the worktrees it is about to delete tracked files from and keeping those already named; a list that is missing or not of that shape names none. From then on the missing files would read as deletions, so anything that would reopen, resume or publish from that checkout refuses; a retry starts a new run repository. The run's records are read again just before each checkout that will be changed, and each build folder and file is checked again just before it is deleted, under the same lease. An interrupted or failed cleaning is reported (`checkout partly cleaned: ...`, exit code non-zero), and the next `--clean-checkouts` prune continues it. A cleaned checkout holds back nothing on any later prune, with or without the flag; its worktrees are still judged by `git status`; in one the marker names as cleaned, an unstaged deletion is not counted as work (the index still holds the file), while an edit, a staged change or an untracked file is.

**Why the cache goes with the dependency directories.** On macOS a `.venv` is an APFS clone of the uv cache (`UV_CACHE_DIR` is `cache/<task>`): a `.venv` file and its twin in `cache/<task>/archive-v0` share one physical extent. Deleting only one side frees almost nothing (about 0.25 GB for 6.5 GB of `du`); deleting both frees the space. So the pair is removed together, and when `cache/<task>` must stay the run's dependency directories stay with it. At the end of a run the cache stays while any record of that task, current or archived, is `running`, `checks-failed`, `failed` and interrupted (resumable at checks), eligible for publication recovery, or holds a `cleanupError`; `prune` holds it for a `checks-failed` or interrupted record only when `--resume-checks` can accept it. It also stays while another run directory of the task is skipped for any other reason (dirty, unpublished and so on): the cache and every one of the task's dependency directories go together or not at all, and the pruned runs of that task are held back with the reason `cache held: <run> skipped`. At the end of a run a retry-eligible `needs-human` or `failed` end does not hold it: a retry starts a new run directory and the cache is regenerable. In `prune` such a run is held back until the cutoff passes, and a `checks-failed` or interrupted record holds the cache only when `--resume-checks` can accept it (a task-file run, see **Age rules**).

**Inputs.** `inputs/<task id>/` (the images of a task's issue, [issue-images.md](../docs/coordinator/issue-images.md#the-inputs-folder)) is removed under the same rules, with no second set: when every run directory that names the task is one `prune` selects, even one with no dependency directory to remove, its folder goes with them, unless one of those runs ended unsuccessfully (an old failed run is selected but keeps its inputs folder). A folder that appears after a run of its task was settled by **Disk first** above stays until a later prune. A task whose record names no run directory, or whose run directory is gone, keeps its folder too, and `prune` lists no line for it. A task whose run directory is skipped for any reason, or whose record cannot be read, keeps its folder. A review that ended `human-review` with a fix commit that was never pushed (a replay, say) is skipped as unpublished, and an unsuccessful one, such as `needs-human`, keeps its folder even once `prune` selects it: both folders stay until the operator deletes them. A folder no record names is removed only when its modification time is over an hour away from now (a time more than an hour ahead of the clock is a skewed one, not a starting run's); a younger one may belong to a review that is just starting (it downloads its images before it takes its lease), and is reported `skipped: no record, and a starting run may still be needed`. A link or file under `inputs/` is left in place. An `inputs/` or an entry that cannot be read is reported `skipped: error: <message>` and left in place; the rest of the command goes on. The folder goes with the task's pruned run directories even when a removal inside one of them failed (that run is then `partly pruned` and its cache kept); the images are copies, downloaded again when the issue is read. Each folder is listed as `<path> pruned` or, with `--dry-run`, `<path> would prune`; a failed removal is `partly pruned` and the exit code non-zero.

**Output.** One line per run, `<run dir> pruned|would prune|skipped: <reason>`, with each path on its own indented line, then one line per `inputs/` entry, `<path> pruned|would prune|skipped: <reason>`. A removal that fails is listed with its path and error, the run (or the inputs folder) is `partly pruned`, the other runs continue, nothing is retried and the exit code is non-zero. A task's `cache/<task>` is removed only after every removal in all of that task's pruned runs succeeded; after a failure it is kept and listed as `kept, a dependency removal in <run> failed`, so a surviving `.venv` is never left without its cache. The closing `runs: total N, ... partly pruned M, ...` line counts run directories only in `total`, `pruned` and `skipped`; `partly pruned` also counts each `inputs/` folder whose removal failed, so a non-zero `partly pruned` need not name a run.

**Two byte figures.** Neither is `st_size` or the `du` of two clone twins.

- `--dry-run` removes nothing and reports allocated bytes (`st_blocks * 512`, a hard-linked file counted once) of the dependency directories and `cache/<task>` as one set (not of `inputs/` folders, which a dry run does not measure), labelled approximate because shared APFS extents cannot be seen from userspace and a directory that cannot be read adds nothing.
- A real run reports freed bytes: the filesystem's free space (`statfs`) measured immediately before and after the removals, with the dry-run figure for comparison. It is measured, and may include other writers and the `inputs/` folders removed.

## Removing a stale activity label

There is no repair command: the activity labels never gate execution, so a stale one is corrected by hand. After `status` shows the execution ended (a saved terminal engine outcome, or an Explore record with final-end evidence), or after you [abandon](#abandoning-a-stranded-execution) it, remove the stale `agent:in-progress` label from its activity target in GitHub (the source issue, or for a Review the reviewed pull request), and add or remove `agent:needs-attention` to match the outcome. The coordinator's warning and the Actions summary name the label and the target to correct. Check first that no other execution of the same issue or pull request is running, because one label per item serves every managed execution. A request GitHub already accepted can still land afterwards, so check the label again once effects settle. Details: [manual label repair](../docs/coordinator/issue-activity.md#manual-label-repair).

## Recovery

### Resume implementation publication

After a failed publication, resolve the blocker shown in Actions and reapply
`agent:implement` on the source issue. Reapplying the label, or manually
dispatching `implement`, routes by saved state. A `publication-started` record
uses publication recovery: the coordinator reopens the recorded run
repository, reruns its saved checks and hook gate against the exact saved
commit, and reconciles the branch, pull request and outcome report. A check or
hook failure ends the attempt for operator attention. Recovery uses the saved
configuration and needs no model credentials. Once the draft is available,
request Review on it to continue. If review already published its final commit
and only the outcome report failed, recovery checks that final commit and
verifies the published branch and pull request before retrying the report.

The routed request is available on the factory host as
`node coordinator/cli.ts run --issue <number> --repo <checkout> --route-saved-state`,
with the ordinary Sandcastle and writer flags. The legacy
`--recover-publication` flag remains available for publication-only recovery.
Without a saved record, the
request is a first implementation. An eligible ended run starts a fresh retry
from the current `main` tip; its old record is archived. The retry rules and
fixed refusal reasons are in [Retry](../docs/coordinator/run-lifecycle.md#retry).
An ineligible request is refused, its record is preserved, and one factory-marked
comment on the issue gives the refusal code, reason and next action (not posted again
for the same request; if the writer cannot post it, only the failed run's summary
records the refusal). Publication
recovery keeps its existing refusal wording and ignores retry limits and new
input requirements. The Actions workflow makes no automatic retries.

New attempts retain the commit in the run repository at
`refs/factory/publication/<commit>` before contacting the publication
destination. A validated run repository can recover a deleted task branch
from that ref at the exact saved commit. If the recorded repository or task
workspace is missing or changed, inspect the saved record and restore its
exact storage before retrying. The coordinator refuses conflicting branch or
pull request state, with two exceptions: a pull request closed unmerged on the
publication branch, whether or not it carries the run marker, is superseded (the branch is force-pushed, a new draft pull
request opens and its body lists every superseded pull request as
`Refs #<n> (superseded, closed unmerged).`), and an open pull request keeps its behaviour. A merged pull
request on the branch always refuses, naming it.

For a failed publication that needs operator action, the coordinator clears
`agent:in-progress` and sets `agent:needs-attention` when its writer can still
access GitHub. [Create both activity labels once per repository](../docs/coordinator/issue-activity.md#what-the-label-means).
If label reconciliation fails, the Actions summary names the stale labels:
after `status` shows the execution ended, or after `abandon`, correct them by
hand in GitHub ([Removing a stale activity label](#removing-a-stale-activity-label)).

| Situation                                                         | Command                                         | Notes                                                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `run --task` ended `checks-failed`, or stopped after implementing | the original `run` flags plus `--resume-checks` | Same task identity and configuration. Skips implementation; reconciles the ended-run report on completion.                                 |
| `run --issue` ended `checks-failed` before publication            | reapply `agent:implement`                       | A [Retry](../docs/coordinator/run-lifecycle.md#retry), not a resume; some ends need a new comment first.                                   |
| `run --issue` interrupted before publication                      | `abandon`, then reapply `agent:implement`       | Also a retry: the interrupted run's work is retained but not continued.                                                                    |
| Explore report, review candidate or review closure not on GitHub  | `explore publish`                               | Reconciles by marker, candidates by footer and title, the review issue by state; never reruns the model.                                   |
| Failed `--review-pr` run                                          | a fresh `--review-pr` run                       | Not resumable; use a new `--branch` and task id.                                                                                           |
| Stale lease file                                                  | remove by hand, only when safe                  | See above, [the stranded-lock steps](../docs/coordinator/issue-activity.md#stranded-lock) and [Abandon](#abandoning-a-stranded-execution). |
| Stranded execution that cannot or should not be recovered         | `abandon`                                       | Local only; see [Abandoning a stranded execution](#abandoning-a-stranded-execution).                                                       |
| Stale `agent:in-progress` or `agent:needs-attention` label        | edit the labels in GitHub                       | After `status` shows the end, or after `abandon`; see [Removing a stale activity label](#removing-a-stale-activity-label).                 |

A run that was abandoned is never recovered: `--resume-checks` refuses it before anything is reopened. A reapplied `agent:implement` can retry it as a new run of the same task, judged by its saved outcome ([Retry](../docs/coordinator/run-lifecycle.md#retry)).

Refusals (an interruption before the implementation result, a model-sandbox setup failure, a missing run repository) and the full mechanics are in [run-lifecycle.md](../docs/coordinator/run-lifecycle.md#recovery).

## Where the rest lives

| Branch                                            | File                                                                                |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `.factory.json`, setup and check semantics        | [docs/coordinator/target-repos.md](../docs/coordinator/target-repos.md)             |
| Phases, correction, end statuses, publishing      | [docs/coordinator/run-lifecycle.md](../docs/coordinator/run-lifecycle.md)           |
| Mounts, guards, hooks, evidence                   | [docs/coordinator/sandbox-boundaries.md](../docs/coordinator/sandbox-boundaries.md) |
| Issue images: the inputs folder, limits, refusals | [docs/coordinator/issue-images.md](../docs/coordinator/issue-images.md)             |
| Explore                                           | [docs/coordinator/explore.md](../docs/coordinator/explore.md)                       |
| Prompt text and deviations                        | [coordinator/prompts/README.md](prompts/README.md)                                  |
| Slow, costly and failing commands in past runs    | [docs/command-report.md](../docs/command-report.md)                                 |

## Claude subscription

Claude uses `--provider claude --model <alias> --claude-token-file <private file>`;
it requires no Codex home. See [private subscription provisioning and limitations](../docs/coordinator/claude.md).
Native cleanup retains exclusion on actual failure or timeout; authenticated acceptance was #167 (closed), and Claude as the factory user was accepted in #892.
