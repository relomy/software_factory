# Local coordinator skeleton

This coordinator keeps factory phase policy separate from Sandcastle's execution API. Run the deterministic fixture directly from the repository root:

```sh
node coordinator/cli.mjs run --task coordinator/fixtures/human-question.json
```

It runs readiness, implementation, checks, review, and correction phases from scripted fixture outcomes. The fixture has two blocking reviews and two corrections, then ends at `needs-human` with the question recorded. State and the single-active-task lease default to `~/.local/share/software-factory/coordinator/`; pass `--state-dir <path>` for a separate local coordination domain. A saved `checks-failed` task can use the narrow `--resume-checks` path described below; this is not general crash recovery.

Sandcastle task files use a normalized shape: `id`, optional `title`, `request`, and `input` with a full Git object id for `head` when the run needs a source revision. The run engine does not require a specification digest. Readiness keeps its separate internal issue pinning policy. State stores task identity as plain fields (head, title, request) with no content digests. The coordinator also pins its Git commit and, when dirty, a SHA-256 digest of tracked changes and untracked file contents. Execution state records the configured runner, model, source repository path, branch, and exact check and setup commands and the commit they were read from.

The engine depends on `phaseRunner.run(phase, context)`. `FixturePhaseRunner` is deterministic and has no model, repository, GitHub, or Sandcastle access. `SandcastlePhaseRunner` supplies the production execution seam using Sandcastle's `createSandbox()` and reusable worktree handle, explicit Codex calls, abort signals, logging, and returned commit identities. Deterministic project checks and the factory policy gates remain in the coordinator.

## Sandcastle execution mode

The optional `SandcastlePhaseRunner` pins `@ai-hero/sandcastle@0.14.0` locally to this directory. Install its locked dependency without lifecycle scripts:

```sh
npm ci --prefix coordinator --ignore-scripts --no-audit --no-fund
```

An explicit run has this shape:

```sh
node coordinator/cli.mjs run \
  --task /path/to/task.json \
  --runner sandcastle \
  --repo /path/to/project \
  --branch factory/task-123 \
  --model gpt-6-luna \
  --codex-home "$HOME/.local/share/software-factory/codex-home"
```

The Sandcastle mode is opt-in; fixture mode remains the default. It requires an explicit task branch, model, task-owned Codex home, repository path, and a `.factory.json` in the target repository (below). The auth directory and `auth.json` must be owned by the executing user and owner-only; the personal `~/.codex` directory and symlinked auth file are rejected. Check commands come from the target repository's `.factory.json`, never from task text or CLI arguments. They execute inside the Seatbelt worktree, one at a time, with a ten-minute per-check limit; the task deadline defaults to 15 minutes and can be set with `--deadline-minutes`. Seatbelt receives only `CODEX_HOME` and its normal private runtime environment. The adapter rejects API-key entries and provider overrides in the target repository's `.sandcastle/.env` and verifies that none are present inside the sandbox. It does not fall back to another provider or model.

### Target repository configuration: `.factory.json`

A run takes its commands from `.factory.json` at the repository root, read from a commit (never the working tree) and strictly validated before any writer, phase runner, worktree or sandbox is created. No command-line option supplies check commands.

```json
{
  "setup": ["npm ci"],
  "checks": ["npm test", "npm run lint"]
}
```

- The file must be a JSON object with only `setup` and `checks`. `checks` is required: a non-empty array of non-blank strings. `setup` is optional: an array of non-blank strings.
- A missing or invalid file ends the command with a non-zero exit and a message naming the file, the short commit and the field. No run state is written and nothing is written to GitHub.
- The setup commands are validated and recorded in the run state (`executionConfig.setupCommands`), and run in the model sandbox before the model starts (see "Setup in the model sandbox" below); the checks and baseline sandboxes run them too. The check commands feed the phase runner, the prompts' `{{checks}}`, and `executionConfig.checkCommands`; `executionConfig.factoryConfigCommit` records the commit the file was read from.
- Commit it is read from: `--implement-from-main` reads the main tip; an explicit task with `--repo` reads the task's `input.head`; `--review-pr` reads the tip of the pull request's target (base) branch, fetched from `origin` in the source checkout, never the PR head (the checks still run on the PR head). Read-only readiness (`--readiness-only`, the `readiness` command) neither requires nor reads the file, and the fixture runner without `--repo` loads nothing.
- `--resume-checks` does not re-read the file: it uses the commands saved in the run state. A saved state from before `.factory.json` (no `setupCommands`) is refused, and so is one that records no check commands.
- The model's own commits never change a run's commands: they are fixed at the starting commit.
- Advice for target repository owners (not enforced by code): make `checks` match the CI jobs required to merge, so a factory PR that passes the factory's checks does not fail CI. This repository follows it: its CI runs `format:check` and `npm test` (see `.github/workflows/ci.yml`), and its `.factory.json` lists both.

Setup semantics (`setup` runs in all three sandboxes, #51 and #52):

- Where and when: in file order, one command at a time, in the model sandbox right after it is created (before any model call), in every checks sandbox before that attempt's check commands, and in the baseline checks sandbox before the baseline's check commands. The checks sandbox is created fresh for every checks attempt (including the final checks after the reviewer's commit), so setup re-runs against the current head, for example after a correction that fixes a lockfile; a failed creation caches nothing. Empty or absent `setup` runs nothing.
- Shared worktree: the model and checks sandboxes share the task worktree, so files setup writes there are visible to later commands in both; the baseline sandbox has its own worktree at the starting commit and gets its own setup run.
- Must be idempotent: it runs again in the same worktree for each checks attempt, so a second run on an already set-up tree must succeed.
- Artifacts must be gitignored (as `node_modules` or `.venv` normally is): a setup that leaves tracked or unignored changes in the new worktree is refused with a message saying so (a non-retryable failure; the worktree and branch are discarded).
- Limit: each command and each check command has the same 5-minute limit (`COMMAND_TIMEOUT_MS`). A command that exits non-zero or exceeds it stops the rest of setup and closes that sandbox. A timeout keeps the stdout lines printed before it (stderr is not available); when there are none, the report and finding say that no output was captured.
- Failure in the model sandbox: setup runs on the starting commit, so a failure is a red main by construction. The run ends `checks-failed` (exit code 2) with the "Main is already red" report naming `setup`, the starting commit and the failing command, and no model call happens. A `--resume-checks` of such a failure is not possible (it needs a completed failed check attempt); re-run after fixing main.
- Failure in a checks or baseline sandbox: setup is one pseudo-check named `setup` in the checks result. A failure yields a `failed` result with a single finding `setup exited with code N: <command>` (or `setup timed out after Nms: <command>`), followed by its output, and no check command runs (the result also carries the structured `setupFailure` `{ command, exitCode, timedOut, timeoutMs, output }`, which attribution reads for the `baseline-setup-failed` evidence; the finding text is built in one place, `setupFinding` in `task-sandboxes.mjs`); the positional `check-NN` names are unchanged. It is attributed like a check (below): failing on the starting commit's baseline too is `pre-existing` (the run ends `checks-failed`), passing there is `introduced` (correction from the shared two-cycle budget). A check failure at head is `unknown` when the baseline's setup failed, because no check ran there.
- Read-only readiness never runs setup (the runner refuses setup commands when read-only).
- Sandcastle's `createSandbox` `hooks.sandbox.onSandboxReady` is deliberately not used: probed on Seatbelt with 0.14.0, it ignores a non-zero exit, ignores `timeoutMs`, and runs entries in parallel, so the coordinator runs the commands itself through `exec`.

Trust boundary: check and setup commands are shell commands that run in the sandbox, and they come from the repository's history (the starting commit, or the pull request's base branch tip for `--review-pr`), not from the model, the task text or the command line. Changes to `.factory.json` deserve careful human review, because merging one changes what later runs execute.

The adapter creates one Sandcastle worktree at the task's recorded base commit and reuses that sandbox across phases. Each readiness, implementation, review, or correction invocation is a fresh Codex call (`captureSessions: false`); the reviewer may edit, add tests, and commit but never push, and the adapter rejects a dirty worktree after review (the coordinator re-checks and publishes the reviewer's commit). Implementers may run the explicitly configured check commands before committing. The coordinator then runs those exact commands as the authoritative deterministic gate after implementation and every correction. Implementations and corrections must commit; the resulting Git head is what the coordinator records. Human approval remains a handoff, and the adapter does not push, merge, or deploy.

Check correction and attribution (#22, `check-attribution.mjs`): correction runs after the initial implementation checks too, not only on `--resume-checks`, up to `MAX_CORRECTION_CYCLES` (2) shared across every correction site (implementation checks, review blocking findings, final checks, hook gate). The module "run checks and attribute failures" (`runChecksAndAttribute({ head, baseCommit }, { runner })`) returns the checks result plus `failures: [{ check, finding, attribution }]` (with `reason` and `evidence` added for `unknown`). A check that passes at `head` is never re-run. If any check fails, the checks are re-run once on the run's starting commit (memoized for the rest of the run) and each failure is labelled `introduced` (fails at head, not on the starting commit), `pre-existing` (fails on both), or `unknown` (no baseline result can vouch for it, see the reasons below). Labels come from check results only, never model text, and only `introduced` failures go to correction. A failure is identified by its check name (`check-NN`, or `setup`); a check that fails differently on both commits is labelled `pre-existing`. The correction decision (`correctionRequest`) depends only on the labelled result and the hook-gate result: correct when any failure is `introduced`, or the hook gate failed. The labelled findings go to the correction prompt (`prompts/README.md`); the attribution is recorded per check attempt (`checkAttempts[].attribution`, entries `{ check, attribution }`, plus `reason` and `evidence` for `unknown`) and the baseline outcome as `baselineChecks` in the run state, and the ended-run report lists it under Verified facts. Mechanism: `SandcastlePhaseRunner` runs the baseline as the same checks phase (`context.baseline`, `context.head` = starting commit) in a throwaway worktree on a `<branch>-baseline` branch at that commit, in a checks sandbox with the same options, source-git guard and `/tmp` mount (`withBaselineChecks` in `task-sandboxes.mjs`); the sandbox, worktree and branch are removed afterwards. The task worktree is never moved (a checkout of the starting commit there would disturb the model's work), and nothing is copied outside the sandbox's native mechanisms. The fixture runner answers the baseline from its checks outcomes keyed by the starting commit.

Pre-existing failures block (operator decision 2026-11-10): a run whose remaining check failures are only `pre-existing` or `unknown` ends `checks-failed` and is not sent to correction, published or reviewed. Introduced failures are corrected first; with a mix, the introduced ones are corrected and, if only pre-existing or unknown failures remain, the run ends `checks-failed`. When every remaining failure is `pre-existing`, the ended-run report states that main is already red, naming the check, the starting commit and the failing names (from the baseline run), and says "No changes were published. Fix main, then re-run." Reason: name-level attribution can hide a new break inside an already-failing check, so a run is not allowed to proceed on top of one. `unknown` (no baseline result) is not claimed to be red main; it ends `checks-failed` with the attribution recorded. Hook gate failures (the checks passed but the gate rejects the range) enter correction in the same way; the run ends `needs-human` only when the shared budget is spent with the gate still failing.

Every `unknown` carries a reason (operator decision 2026-11-10), from a fixed set; the labels and the correction and blocking logic are unchanged, and the report never says main is red for `unknown`:

| `reason`                | meaning                                                                                 | `evidence`                                                           |
| ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `baseline-error`        | the re-run on the starting commit threw                                                 | `{ commit, message }`                                                |
| `baseline-question`     | the re-run asked a question                                                             | `{ commit }`                                                         |
| `no-baseline`           | `head` is the starting commit, so there is nothing to compare with (e.g. `--review-pr`) | `{ commit }`                                                         |
| `baseline-setup-failed` | setup failed on the starting commit, so no check ran there                              | `{ commit, command, exitCode }` (or `timedOutAfterMs` for a timeout) |

The ended-run report prints it under Verified facts in plain words, for example ``Failing check check-02: unknown at commit <head>: setup failed on 1111111 (`npm ci` exited 1), so no check ran on the starting commit``.

A saved `checks-failed` state with correction budget left is now reachable only by an operator abort at the failing check, since a fresh run corrects first.

Hook bypass (`hook-gate.mjs`): implementation commits follow the target repo's commit conventions and must never bypass its hooks (no `--no-verify`, no `core.hooksPath` override). One verification ("verify this commit range before pushing", `rangeRejected` in `engine.mjs`) runs over the whole `startingCommit..current head` range on every head whose checks passed, before it is pushed, reviewed or handed off: the initial draft-branch push and any later push (after review or correction). A head already verified clean is not re-run. There is no per-phase gate. It re-runs the repo's `commit-msg` hook against each commit message and `pre-commit` against each commit's diff (in a throwaway detached worktree). Hooks come from the starting commit, not from the model's commits: `core.hooksPath` is resolved explicitly from the source repo's config (else git's default hooks directory), both of which the sandbox cannot write; when the hooks directory is tracked in the tree (for example `.githooks/`), the scripts are read from a checkout of the starting commit, and tracked hook config (`.githooks/`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.*`) is restored to the starting commit's version in each scratch checkout. A repo with no executable hooks has nothing to bypass. A rejection means the commit was made with hooks skipped, so nothing is pushed or published (a rejection before the draft push means no branch and no pull request). The rejection is treated like a failed check (operator decision 2026-11-10, #22): it enters correction within the shared budget, and the run ends `needs-human` (a contract violation) only if correction cannot fix it. The result is recorded as `hookBypass: { detected, evidence, hookChanges }` in the run state. `hookChanges` lists every model commit that changes hook files or hook config paths (`[{ commit, paths }]`); this is a flag, not a failure, and the edit never loosens the gate. A detected bypass and any hook-file changes are listed in the ended-run report. Limits: a bypass whose commit the hooks would accept is not detected (nothing was violated); hooks outside the listed config paths that a repo reads from the tree are not restored.

Sandcastle 0.14.0 exposes its structured `Output` helper on top-level `run()`, but not on reusable `createSandbox().run()`. Since phases need the same named task worktree, this adapter asks for one `<factory-result>` JSON block and strictly parses it, then the coordinator validates its shape. Sandcastle still supplies process invocation, sandboxing, worktrees, cancellation, logs, and commit identities.

No actual application task, sandbox, or model invocation was made while adding this adapter. A real run requires an operator-reviewed task file, repository path and base commit, branch, model, task-owned auth directory, and deterministic check commands. No pilot project or ticket is selected by this adapter.

The filesystem lease serializes all tasks sharing one state directory. A process crash leaves its lock in place deliberately, so another process cannot silently duplicate work. Inspect the lock owner and process before removing a stale lease by hand. General crash recovery is not implemented.

### Direct implementation run

`run --issue <number> --repo <checkout>` fetches the issue title, body, and comments once on the host, then builds the request in memory. It needs no task file. `--no-writers` runs the complete local workflow without GitHub writes and gives the task a distinct `-dry` id suffix. Issue task IDs are sanitized and shortened deterministically when needed. The implementation branch is derived from the task id and cannot be overridden. `--task <path>` remains available for local tasks; it cannot be combined with `--issue`. The coordinator resolves the repository's `main` tip at run start. Local task files do not require a specification digest.

When publication writers are enabled, an `implemented` result must include a one-line `prTitle` and a `prBody` with the `/pr` headings. The prompt asks the model to follow the target repository's title convention; the coordinator does not hard-code one repo's convention globally. Missing or invalid text ends `needs-human` with no draft PR. `--no-writers` does not require PR text. The coordinator owns the factory marker, optional issue-closing directive, and commit footer. Model-written bodies that contain factory markers or GitHub issue-closing directives are rejected.

#### Reviewing an existing factory pull request

`--review-pr <number> --repo <checkout>` (with `--task`, `--branch`, runner options as above) starts a run from the pull request's current head, which is recorded as the run's starting commit. The pull request must be open, carry a factory run marker, and live on a `factory/` branch. The run executes the checks on that head, then the final review sequence: fresh review, re-checks of any reviewer commit, a guarded expected-SHA push to the pull request's branch, one review comment, and the ready transition. The reviewer receives the current PR title and body alongside the task and discussion. On edits, the coordinator preserves the original run marker, closing directive, and starting commit while updating the footer's `Head`. If a reviewer commit or final-check correction changes the published head, the body is updated even when its model-written text is unchanged. The reviewer compares against the merge-base of that head and the tip of the pull request's own target branch (fetched from `origin` once, the same fetch that supplies `.factory.json`), so its diff and log are the pull request's changes; the starting commit and every publication guard stay on the head. The run records the target branch, its tip, the merge-base and the head in `pullRequestReview`. A pull request whose diff is empty gets a comment saying there was nothing to review instead of a "final review completed" comment, and still goes ready. The run reports to the pull request itself. It uses the same writer identity rules and cannot be combined with `--no-writers`, `--implement-from-main`, readiness, or resume options. The task id must be new for each such run. A missing update capability is checked before pushing; if GitHub rejects a metadata edit after a successful push, the run fails with the new pushed commit retained in `publication` state and does not mark the PR ready.

#### Writer identity

Decision (operator, 2026-11-09): issue #1 is deferred. `run --issue <number>` uses the selected repository and reports to that issue; pull requests are based on `main`, and the draft pull request body carries `Closes #<issue>` so the issue closes when the pull request merges. The run gets the issue reporter, the gh-backed draft PR publication (find by marker, create draft, review comment deduped by marker, mark ready), and a discussion reader that gives the reviewer the issue and pull request discussion in addition to `input.comments` (a read failure is recorded as a `discussion-read-failed` event and does not fail the run). Writers use the scoped credential in the `FACTORY_WRITER_TOKEN` environment variable when set (never passed on the command line; used as `GH_TOKEN` for `gh` and as a git auth header for push); otherwise they fall back to the operator's current `gh` login and ambient git credentials. The identity actually used (`explicit-credential` or `gh-fallback`, plus the `gh` login when resolvable, never the token) is recorded as `writerIdentity` in the run state, the CLI output, and the ended-run report. With `--no-writers` the identity is recorded explicitly as `{ mode: "none" }`, no GitHub writes are made, and the ended-run report is stored in the state (`report.status: "not-published"`, with `report.body`) and printed after the JSON summary. An implementation that raises a question after edits (committed or not) ends `needs-human`, not `failed`: the state keeps the questions, the blocker, and for uncommitted edits a diff summary (`implementationReport.diffSummary`), and the edits stay in the retained worktree. The report always says whether checks were run. Every ended run prints a JSON summary with the phase (`failedPhase` for failures), error, evidence paths, and, for Sandcastle runs, the worktree path and the exact cleanup command. Sandcastle removes a worktree on close unless it has uncommitted changes, so the worktree path and its removal step (`git -C <repo> worktree remove --force <worktree> || true`) are printed only while the worktree is on disk; the command always ends with `git -C <repo> worktree prune; git -C <repo> branch -D <branch> || true`. The steps are independent, so the branch is deleted even when the worktree is already gone, and the steps that can find nothing to do exit quietly so a second run succeeds. A failed run also prints its error on stderr. The ended-run report keeps the model's work when the run fails after the model finished (for example at the source-git-data guard): the model's summary, the commit it left (`Implementation commit`, marked as followed by the failed phase), and the task branch at that commit. When the source-git-data guard fails a phase, the report shows the first 10 changes and a pointer to the full list, which is stored as run evidence (`source-git-diff-attempt-*.json` under the state directory's `evidence/<task id>/`, also listed in the printed `evidence` paths) and never published beyond that path.

The CLI exit code follows the end status (the `status` string in the JSON summary stays the source of truth; the mapping lives in `exitCodeForStatus` in `coordinator/cli-output.mjs`):

| Exit code | End status                                                           |
| --------- | -------------------------------------------------------------------- |
| 0         | `human-review`, `readiness-complete`, `triage`, any completed status |
| 1         | `failed` (also any thrown error)                                     |
| 2         | `checks-failed`                                                      |
| 3         | `needs-human`                                                        | Adapters live in `coordinator/gh.mjs` and take an injected command runner; tests use a fake `gh` and never touch GitHub. |

Reconciliation disposition: the readiness-parent continuation and setup-recovery lineage paths (`--implement-after-readiness`, `--retry-implementation-setup`), the input-identity digests, and the final-review digest fields were removed, per the spec ("Remove the special digest identity, child lineage, and legacy compatibility requirements"). The followup1 lineage diff was dropped by the operator on 2026-11-09 and is not carried forward.

### Reusable issue readiness command

Fetch an issue through `gh`, pin its exact title/body and source branch head, save the task manifest owner-only, and run one readiness-only Sandcastle task. The repository is inferred from `origin`; `--issue` is the issue number. Task identity, retry behavior, fetching, Sandcastle execution, and evidence capture are shared across issues.

```sh
node coordinator/cli.mjs readiness \
  --repo /path/to/project \
  --issue 247 \
  --branch main \
  --codex-home "$HOME/.local/share/software-factory/codex-home"
```

The task id defaults to `github-<owner>-<repo>-issue-<number>-readiness`; use `--task-id` to resume or reconcile a previously pinned task. A proven failed pre-model setup can be retried with `--retry-setup`, subject to the existing same-task/configuration checks and one-retry cap. Completed readiness cannot be retried. Repository-specific pinned input values and results remain task data; execution and publication policy live in the coordinator.

To publish the existing readiness result, use the same command with `publish` and the task identity:

```sh
node coordinator/cli.mjs readiness publish \
  --repo /path/to/project \
  --issue 247 \
  --task-id github-owner-project-issue-247-readiness
```

The shared factory policy adds `needs-human`, removes only `agent:readiness` when present, and preserves every unrelated label. Publication places one comment marked with task and readiness-attempt identity. A retry finds the marker before posting and records the comment URL/time and label outcomes in an owner-only publication record. When the result label is absent from the GitHub repository, the command creates it with a neutral gray color before applying it. Publication never reruns readiness or calls a model.

### Explicit continuation from a human answer

A published question ends its run. To continue, explicitly name the ended task and one comment on that same issue:

```sh
node coordinator/cli.mjs readiness continue \
  --repo /path/to/project \
  --issue 247 \
  --task-id <exact-published-parent-task-id> \
  --answer-comment-id 123456789 \
  --branch main \
  --codex-home "$HOME/.local/share/software-factory/codex-home" \
  --state-dir "$HOME/.local/share/software-factory/coordinator"
```

Continuation fetches the named comment from the target issue and requires a still-open issue, the latest published readiness question, unchanged pinned issue requirements, a non-empty human comment newer than the question, and a completed `needs-human` parent run. Factory readiness comments and answers for a superseded question are rejected. The answer body and SHA-256 digest, source comment ID/URL, question comment ID/digest, readiness-attempt identity, and parent/child task identities are recorded in owner-only state. The original run history is retained; each answer creates a distinct readiness-only child run whose request contains the pinned answer. Readiness results do not authorize implementation.

For legacy parents without the generated `github-<owner>-<repo>-issue-<number>-readiness` identity, pass the exact saved `--task-id` and its `--state-dir`. If its saved request manifest is outside `requests/<task-id>.json`, also pass its exact path with `--parent-request`. Such a parent is accepted only when the request and completed attempt agree on the task, its published record agrees on task/repository/issue/current question, and the target issue title/body still match the pinned request. The child remains linked to that legacy parent identity; the legacy state, request, publication, and phase evidence remain untouched.

The explicit trigger is local command invocation; no polling, automatic comment event, or label trigger is configured. Repeat dispatch for the same unchanged answer resolves to its child run. If the dispatcher stopped after pinning but before the child state was created, repeating the same explicit command can start that same child identity; the shared task lease prevents two child runs from executing at once. If the comment was edited after pinning, continuation fails closed. `--repin-answer` records the previous digest/body and explicitly authorizes a new child identity for the edited content.

The linked answer chain stops after three answer-driven runs total. A subsequent question stays `needs-human`; the limit is shared by descendants so a chain cannot loop indefinitely. A later question can be published by naming its child `--task-id`, then answered with the same explicit `readiness continue` command. Each child remains readiness-only and respects the configured run deadline.

Readiness attempts write owner-only setup or preflight evidence, including pre/post source head and status, task-worktree head/status, the denied-write probe stderr, and changed-path kinds (`tracked-change` or `untracked`). Provider credential values are never captured.

Deterministic checks, including mock setup failure/retry and branch setup, run with:

```sh
node --test coordinator/*.test.mjs
```

Implementation, review, and correction calls get a task-owned `TMPDIR` (`<runtime>/tmp/agent-*`, mode `0700`, removed after the phase) through Sandcastle's native agent-provider `env` option, which overrides Seatbelt's default `TMPDIR` for the agent command. Before the model is invoked, a probe runs `git status` and a shell heredoc in the sandbox with that `TMPDIR`; a failing probe fails the phase with an error naming the probe and the directory, and the model is not invoked. Read-only readiness keeps Seatbelt's native private `TMPDIR` (the runtime mount is read-only there) and has no probe.

### Check temp directory under Seatbelt (decision, 2026-11-10)

Each check command runs with a task-owned `TMPDIR` (`<runtime>/tmp/check-*`, mode `0700`, removed after the check). A child that scrubs its environment and runs from `/` (capture_workflow's provider command) never sees it, and Python's default temp search then probes only `/tmp`, `/var/tmp`, `/usr/tmp` and the current directory. Seatbelt denies all of them, so it fails with `No usable temporary directory found in ['/tmp', '/var/tmp', '/usr/tmp', '/']`. On unchanged capture_workflow `5708ca9` this failed five check-03 modules.

Options, checked against Sandcastle 0.14.0's `seatbelt()` options (`env`, `mounts`; the writable set is the mounts plus a private `HOME` and `TMPDIR`):

- Keep `/tmp` denied and rely on `TMPDIR` alone: this is the failing state.
- A task-scoped `/tmp` subpath (a task-named directory under `/private/tmp` mounted writable): rejected. Python creates its probe file in `/tmp` itself, so a subpath does not satisfy the search. Observed: the same `FileNotFoundError` with `/private/tmp/<task-dir>` mounted.
- Remap the sandbox `/tmp` to a task-owned directory: not offered. Seatbelt mounts require `sandboxPath` to equal `hostPath`; Sandcastle only overrides `TMPDIR`, which the scrubbed child ignores.
- Mount the host `/tmp` writable through the native `mounts` option: chosen, for checks only. It is the only native mechanism that makes the default search work, with no Seatbelt profile of our own and no change to the target repository. Observed: check-03 passes on unchanged `5708ca9`.

Decision on `/tmp`: **checks only**. The runner opens one task worktree and two Sandcastle sandboxes on it (`coordinator/task-sandboxes.mjs`, via `createWorktree` and `Worktree.createSandbox`). The `model` sandbox serves every model phase and the runner's git and status reads, and has no `/tmp` mount. The `checks` sandbox, opened on first use, serves the check commands and their temp-root setup, and adds the host `/tmp` mount. Read-only readiness runs no checks and never mounts `/tmp`. Seatbelt resolves `/tmp` to `/private/tmp`; `/var/tmp` and `/usr/tmp` stay denied. The two sandboxes are otherwise identical (same env, same mounts, same worktree, same task `TMPDIR` handling).

Why: the host `/tmp` is shared state holding other processes' files and unix sockets. With the mount in the model sandbox, the model could list, read, write and delete all of it (probed 2026-11-10). A model phase now gets `Operation not permitted` on `ls /tmp`.

Remaining exposure, narrowed rather than removed: checks execute the repository's test code, and the model authors and edits that code. Model-authored test code therefore still runs in the check sandbox with host `/tmp` read/write. The real fix is for the target repository to pass `TMPDIR` to its scrubbed children, after which no host `/tmp` mount is needed; the factory cannot assume that change.

The read-only `xcrun_db` mount stays on both sandboxes: it is one already-populated cache file, never written, holds no secrets, and model-phase `git` run with a scrubbed `PATH` hits the same `/usr/bin/git` shim.

Isolation cost: `/private/tmp` is shared host state, so a check command can read and write other processes' temporary files there. It is not task-owned, and the coordinator does not clean it: children remove their own temporary files, and the task-owned `TMPDIR` (still set for every check and agent phase) remains the cleaned-up area for children that honour it. The target worktree is not written to. The credential boundary is unchanged: the sandbox still receives only the task-owned Codex home. The agent `TMPDIR` and its preflight probe are unchanged.

The service-test modules (`test_service_workflow`, `test_service_recovery`, `test_service_sigterm_shutdown`) were not fixed by `/tmp`; their cause is a second, different one. `capture_workflow serve` computes its build identity with `git` under `environment={"PATH": "/usr/bin:/bin"}`, which is the `/usr/bin/git` xcrun shim. Under Seatbelt the shim cannot create its cache file in the per-user Darwin temp directory (`getconf DARWIN_USER_TEMP_DIR`, not `/tmp`) and prints about 280 bytes of `couldn't create cache file ... xcrun_db-*` errors to stderr. git still exits 0, but the service's 256-byte stderr limit raises `OutputLimitExceeded`, the service never starts, and `status.json` never appears. So the temp-dir cause is ruled out for `/tmp` and confirmed for the Darwin temp directory. The fix is a native read-only mount of the host's `xcrun_db` cache file (the runner has already populated it by resolving Git through `xcrun` on the host): the shim finds a valid cache and stays silent. That is narrower than mounting the Darwin temp directory, which holds the operator's other temporary files; nothing there becomes writable. If the cache file does not exist, no mount is added.

Test: `coordinator/check-temp-seatbelt.test.mjs` runs real Seatbelt (skipped where Seatbelt or python3 is unavailable): a check child with a cleared environment creates a temp file, a scrubbed-PATH `git` prints nothing to stderr, and writes to the checkout's parent directory and `/var/tmp` are denied; the model sandbox on the same worktree gets `Operation not permitted` listing `/tmp`. `coordinator/sandcastle-runner.test.mjs` asserts that model-phase sandbox options contain no `/tmp` mount. Proof: with both mounts (`/tmp` on the checks sandbox), check-03 of capture_workflow `5708ca9` (unchanged) passes under the runner, `Ran 904 tests in 118 modules ... failures=0 errors=0 skipped=25`; with the `/tmp` mount alone it fails exactly the three service modules.

### Source checkout git data under Seatbelt (decision, 2026-11-10)

Sandcastle's native worktree shares the source repository's `.git`. It already denies writes to `config`, `hooks/` and `info/`, but the sandbox could write refs, `HEAD`, `packed-refs` and `description`: probed, a sandboxed `git update-ref refs/heads/main` moved the source checkout's `main`, and one junk line in `packed-refs` broke every git command in the repository (issue #31). `coordinator/source-git-guard.mjs` closes this in two layers.

- Prevention: `HEAD`, `packed-refs` and `description` of the source git dir are native read-only `mounts` (Sandcastle denies writes, rename and unlink for them). They are on both sandboxes: the model sandbox needs them most, and the checks sandbox runs model-authored test code, with no cost, because the task never writes them (its own `HEAD` is under `.git/worktrees/<name>/`). Sandcastle rejects a mount whose host path is missing, so the guard mounts only the files that exist when the run opens; a repository without `packed-refs` gets no prevention for it (the model could create one), and detection still covers it.
- Detection: before and after every model phase (`sandbox.run`) and the whole checks phase (checks run model-authored code), the runner snapshots `git for-each-ref`, the source `HEAD` and the parsed `packed-refs` on the host. Any difference other than the task branch ref ends the run `failed`: another `refs/heads/*`, `HEAD`, `refs/tags/*`, any other ref namespace, or a `packed-refs` that cannot be parsed. The exact differences are listed in full in the phase diagnostics file and in the `source-git-diff` run evidence (`sourceGitDiff.path` in the run state); `sourceGitChanges` in the run state and the ended-run report keep only the first 10 and point to that evidence. Nothing is restored. A ref store that git can no longer read is reported as a change too. Writes under `.git/worktrees/<name>/`, `objects` and `logs` are not compared.
- Remote-tracking refs are informational: changes under `refs/remotes/*` (for example from a `git fetch` in a check or model phase) never fail the run. They are recorded in `sourceGitInformational` in the run state and listed in the ended-run report. `packed-refs` is compared as a parsed ref set, not as bytes, so a fetch that rewrites it for remote refs only passes, while a changed `refs/heads/*` or `refs/tags/*` line, or any unparseable line, still fails.
- Automatic gc is disabled in both sandboxes through git's environment config (`GIT_CONFIG_COUNT`, `gc.auto=0`, `maintenance.auto=false`), merged into Sandcastle's native sandbox `env` with the existing entries. The operator's own git is unaffected.
- Refs cannot be made read-only: the task branch ref lives in `refs/heads`, so the model can still move another branch or create tags; detection is the control there.

Test: `coordinator/source-git-guard.test.mjs` (snapshot and compare, on throwaway repositories) and `coordinator/source-git-seatbelt.test.mjs` (real Seatbelt, skipped where unavailable): in the model sandbox `git add`, `git commit`, `git status` and `git log` work in the worktree, writes, removal and rename of the three files are `Operation not permitted`, a forced `update-ref` of `main` is reported, and fetch-style `refs/remotes` changes pass as informational. The live `--no-writers` dry run on capture_workflow#217 is pending.

### Sandcastle result evidence (current state, 2026-11-09)

Each phase invocation records its complete returned `createSandbox().run()` object before stdout parsing or coordinator verdict validation. The per-attempt JSON artifact lives at `<state-dir>/evidence/<task-id>/<phase>-attempt-<number>-<uuid>.json`; its relative path and capture time are stored in that phase's `history[].evidence` array. A later validation or execution error gets a separate immutable artifact linked alongside the returned result. Attempts and resume runs therefore keep distinct artifacts. Files are created owner-only (`0600`) in an owner-only evidence directory (`0700`). There is no automatic retention or deletion; the task owner manages this local evidence.

The serializer preserves enumerable returned fields, including every iteration, usage snapshot, session ID/path, stdout, commits, completion signal, branch, log path, and fields added by a later Sandcastle version. It encodes `undefined`, functions, symbols, bigints, non-finite numbers, dates, errors (including their own non-enumerable standard fields), accessors, and circular references explicitly; accessors are described but never invoked. Function values such as `resume` and `fork` are recorded by name because their behavior cannot be serialized. Serialization is bounded to 32 object levels and 100,000 visited values, with an explicit marker at either limit. The pinned `0.14.0` `SandboxRunResult` contains no structured `output` field; the adapter's parsed verdict remains in normalized policy state, separate from the raw stdout artifact. `logFilePath` is returned, but Sandcastle does not return log contents as part of this object; its logging file remains at the configured diagnostics path. When a call throws before returning, an error artifact records the Error and its own data fields. Usage is preserved exactly when returned; missing usage remains unavailable and is not represented as zero or complete accounting. No aggregate usage total is inferred.

Artifacts can contain model stdout and error details, so they remain under the local task state directory and are never copied to Git, task state fields, or console output. This capture records Sandcastle's returned object and thrown error data, not arbitrary process environment values or unreturned partial state internal to Sandcastle.

### Sandcastle project isolation and checks-only resume

Sandcastle runs use its native managed named-branch worktree at `<repo>/.sandcastle/worktrees/<branch>` inside the supplied `--repo` checkout; there is no external task clone. If Sandcastle or Seatbelt cannot create that worktree, the run reports the observed error and stops; it does not fall back to another layout. The task branch is created in the checkout at the run's starting commit when absent; a pre-existing branch at another commit is refused.

Seatbelt mounts the task-owned runtime directory, task uv cache, supplied task-owned Codex home, and (read-only) the checkout root's `pyproject.toml`, which uv's ancestor workspace discovery reads from the nested worktree (observed denial otherwise). The factory knows nothing about Python: it builds no virtual environment and requires no Python version file, so a Node-only repo reaches its checks. Check temporary files live in a private (mode 0700) `tmp` directory under the runtime directory, one per check as `TMPDIR`. `UV_CACHE_DIR` points at the task cache. createSandbox hooks are not used for setup (Sandcastle 0.14.0 ignores their exit code and `timeoutMs` and runs them in parallel; the coordinator runs the `.factory.json` setup commands itself through `exec`, see "Setup in the model sandbox"), and nothing relies on their exit/timeout behavior. Before Sandcastle computes its toolchain PATH, the runner resolves Git through `xcrun` and temporarily prefers the Command Line Tools Git binary to avoid xcrun's shared host temp cache under Seatbelt.

Model-free proof of this layout (real Sandcastle and Seatbelt, no model, no credentials): `node coordinator/native-worktree-check.mjs [--output evidence.json]`. It is not part of `node --test coordinator/*.test.mjs`. Recorded run: `docs/evidence/native-worktree-seatbelt-check-2026-11-09.json`. Fixture tests with fake sandboxes are not evidence of OS sandbox access or interpreter activation.

`--resume-checks` is a narrow recovery path for a saved `checks-failed` task. It requires the same task id, base head, spec revision, task content (title and request), coordinator commit/dirty digest, and execution configuration, plus a completed failed check attempt. It resumes at the saved current app head, skips readiness and implementation, and may use the remaining portion of the existing two-cycle correction limit. An optional `--intervention <note>` records the operator's reason for resuming. Human questions and resume actions are recorded in the task event history. Check attempts retain their head, outcome, findings, and attempt-specific diagnostic filenames. If a deterministic check times out or is cancelled, Sandcastle's streaming callback preserves a bounded stdout tail and an error JSON records the head, attempt, reason, and unavailable stderr; stdout truncation is marked explicitly. Questions still end at `needs-human`; after successful checks the ordinary fresh-context review runs against the exact current head and task/spec content. It uses the check commands saved in the run state rather than re-reading `.factory.json`, and refuses mismatched identity or any other saved state, including a state saved before `.factory.json` support. This does not provide general crash recovery or restart of an interrupted model phase.

Terminal `human-review` and `needs-human` states are handoffs. This coordinator has no GitHub adapter, merge operation, deployment operation, or trigger integration.

When a `publication` option (git + tracker seams) is supplied, review is the final step: after the draft PR, the reviewer's resulting commit gets final checks (failures allow corrections within the existing two-cycle budget and deadline, then another check run; persistent failure ends `checks-failed` with the PR still draft). That end also posts one PR comment, best effort. The comment has fixed text and points to the run report, and a per-run marker keeps a repeat from adding a second. No PR, no writers, or any other end posts nothing. A failed write is recorded as a `final-checks-notice-failed` event and does not change the outcome. On success the coordinator pushes with `--force-with-lease` against the last published SHA, posts a review comment (`tracker.postReviewComment`), and marks the PR ready (`tracker.markReady`). A moved remote head refuses the push and the run fails with the PR draft. Merge and deployment stay manual.
