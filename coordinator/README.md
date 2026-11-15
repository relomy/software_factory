# Local coordinator skeleton

This coordinator keeps factory phase policy separate from Sandcastle's execution API. Run the deterministic fixture directly from the repository root:

```sh
node coordinator/cli.mjs run --task coordinator/fixtures/human-question.json
```

It runs readiness, implementation, checks, review, and correction phases from scripted fixture outcomes. The fixture has two blocking reviews and two corrections, then ends at `needs-human` with the question recorded. State and the single-active-task lease default to `~/.local/share/software-factory/coordinator/`; pass `--state-dir <path>` for a separate local coordination domain. A saved `checks-failed` task can use the narrow `--resume-checks` path described below; this is not general crash recovery.

### Local status

`node coordinator/cli.mjs status [--state-dir <path>] [--task-id <id>] [--json]` inspects existing local state without acquiring a lease or changing it. The overview groups human handoffs and uncertain ownership first, then potentially in-flight tasks and recent outcomes. The human overview limits recent outcomes to ten; JSON contains every discovered task. An exact task ID shows detail, including available evidence paths and individually assessed recovery prerequisites. Presence of a path does not establish its integrity or eligibility for recovery.

Saved outcomes are separate from observations; missing metadata and old activity do not prove that a process or its descendants are absent or stalled. The local human-action state can be stale relative to GitHub. The command does not contact GitHub, determine that recovery is safe, or perform recovery. It exits 0 for a complete inspection, including attention items and no matches, 1 for incomplete inspection, and 2 for invalid arguments.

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

The adapter creates one Sandcastle worktree at the task's recorded base commit and reuses that sandbox across phases. Each readiness, implementation, review, or correction invocation is a fresh Codex call (`captureSessions: true`, so a turn can be resumed; see "Continuation after a missing result"); the reviewer may edit, add tests, and commit but never push, and the adapter rejects a dirty worktree after review (the coordinator re-checks and publishes the reviewer's commit). Implementers may run the explicitly configured check commands before committing. The coordinator then runs those exact commands as the authoritative deterministic gate after implementation and every correction. Implementations and corrections must commit; the resulting Git head is what the coordinator records. Human approval remains a handoff, and the adapter does not push, merge, or deploy.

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

Sandcastle's own output (`sandcastle-ignore.mjs`): Sandcastle creates `.sandcastle/worktrees/` (and by default `.sandcastle/logs/`) inside the repository it runs against, and the coordinator reads `.sandcastle/.env` there. Sandcastle's `init` command writes a `.sandcastle/.gitignore` for these, but the factory never runs `init`. Without one, a leftover worktree shows as untracked and marks the coordinator identity dirty, and a `git add -A` in the target repository could stage Sandcastle logs or `.sandcastle/.env`. Host-side, before the first Sandcastle sandbox or worktree of a repository, the coordinator therefore creates `<repo>/.sandcastle/.gitignore` (and `.sandcastle/` if needed) when the file does not exist, with exactly the lines `.gitignore`, `.env`, `logs/` and `worktrees/`; the first line makes the file ignore itself, so it never shows as untracked. It never overwrites an existing file. If the file exists but `git check-ignore` says `.sandcastle/worktrees/` is not ignored, the file is left alone and the coordinator warns on stderr. The outcome (`created`, `present` or `present-incomplete`) is recorded in the run state as `sandcastleIgnore`, in the diagnostics directory (`<task>-sandcastle-ignore-run-<run>.json`), in the ended-run summary (`sandcastleIgnore`, with a one-line `summary`; `not-run` when the sandbox never opened), and in the report. The created file is a new untracked-then-ignored file in the target repository's working tree: the coordinator does not commit it, so a repository that wants it versioned commits it deliberately.

Git hooks in the model sandbox (`sandbox-hooks.mjs`, #82 for the part not covered): a model commit runs the repo's hooks only if git can find them from the task worktree. husky's generated, gitignored hooks directory (`.husky/_`) is made by `husky`, which first writes `core.hooksPath` to the shared git config; the sandbox denies that write (`could not write config file ... Operation not permitted`, and `npm run prepare` still exits 0), so husky stops before generating the directory. The `core.hooksPath=.husky/_` the operator's host run left in the source config is shared with the worktree and points at a directory that does not exist, so git silently ran no hook. After the task worktree exists and before setup runs in the model sandbox, the coordinator therefore resolves the source checkout's hooks directory (`resolveHooksDirectory`, shared with the hook gate) on the host and copies it into the worktree when all of these hold: it is a configured `core.hooksPath` inside the source tree; it exists there and has files; it is absent from the worktree; every file in it is git-ignored (`git check-ignore`, which also excludes tracked files; husky's own nested `.gitignore` of `*` is enough); the source hooks directory holds no symlink (a copied relative link would be rewritten to an absolute source path); no file names the source checkout's absolute path (such a hook would fail in the sandbox, which cannot read the source tree; `~` and `$HOME` are fine, husky's generated `h` uses them, and they expand when the hook runs inside the sandbox); and no component of the destination path inside the worktree is a symlink, with its deepest existing ancestor resolving inside the worktree (so the copy cannot be steered outside it). A copy that fails midway removes the partial directory. It never writes git config and never overwrites a directory the worktree already has. A checks sandbox shares the worktree, so it needs nothing more; a baseline worktree is not prepared (no model commits there). The outcome is recorded in the run state as `sandboxHooks`, in the diagnostics directory (`<task>-sandbox-hooks-run-<run>.json`), in the ended-run summary (`sandboxHooks`, with a one-line `summary`), and in the report. When the outcome is `unavailable`, the coordinator also prints one plain warning line on stderr as it happens. A run whose sandbox never opened has no recorded outcome, and its summary says `sandboxHooks: { outcome: "not-run", summary }` rather than `null`:

| `sandboxHooks.outcome` | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                | Report                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `copied`               | the generated hooks directory was copied into the worktree (`directory`, `files`)                                                                                                                                                                                                                                                                                                                                                                      | a Verified facts line                                |
| `present`              | hooks are already available: a tracked or otherwise existing directory in the worktree (`location: "worktree"`, never overwritten), or native hooks in the shared git directory (`location: "git-directory"`)                                                                                                                                                                                                                                          | a Verified facts line                                |
| `none`                 | no hooks configured (no `core.hooksPath` and only git's sample hooks, or an empty directory outside the tree)                                                                                                                                                                                                                                                                                                                                          | a Verified facts line                                |
| `unavailable`          | hooks are configured but the sandbox's commits ran without them; `reason` says why: the directory does not exist in the source checkout (husky never ran on the host), it is not git-ignored, it is empty, a file names the source's absolute path, it is outside the source checkout, the source directory contains a symlink, the destination path in the worktree contains a symlink or resolves outside it, or the check or the copy itself failed | a paragraph before the Findings, so it is not missed |

`unavailable` never stops the run: the hook gate still re-runs `commit-msg` and `pre-commit` from the starting commit on the host over every model commit, so a commit that skipped its hooks is caught there and corrected. The in-sandbox hooks give the model feedback before the commit, and a commit that already passes. Limits: the copy is correct only for hook managers whose generated directory is path-relative (husky 9 is); a repo whose operator never ran husky on the host has nothing to copy, and the fix is to run husky there once. Hook managers that install into the git directory (pre-commit framework, lefthook) are not helped by the copy: their shims already run, but a shim that names an interpreter under the unreadable host home fails every commit in the sandbox (`Operation not permitted`). Reporting that as an environment problem rather than the model's change is not implemented; see #82. The real-Seatbelt test `sandbox-hooks-seatbelt.test.mjs` (macOS only, needs the network for `npm ci`) checks that a sandboxed commit with a bad subject is rejected by `commit-msg` and that `lint-staged` formats a staged file.

Hook bypass (`hook-gate.mjs`): implementation commits follow the target repo's commit conventions and must never bypass its hooks (no `--no-verify`, no `core.hooksPath` override). One verification ("verify this commit range before pushing", `rangeRejected` in `engine.mjs`) runs over the whole `startingCommit..current head` range on every head whose checks passed, before it is pushed, reviewed or handed off: the initial draft-branch push and any later push (after review or correction). A head already verified clean is not re-run. There is no per-phase gate. It re-runs the repo's `commit-msg` hook against each commit message and `pre-commit` against each commit's diff (in a throwaway detached worktree). Hooks come from the starting commit, not from the model's commits: `core.hooksPath` is resolved explicitly from the source repo's config (else git's default hooks directory), both of which the sandbox cannot write; when the hooks directory is tracked in the tree (for example `.githooks/`), the scripts are read from a checkout of the starting commit, and tracked hook config (`.githooks/`, `.husky/`, `.pre-commit-config.yaml`, `lefthook.*`) is restored to the starting commit's version in each scratch checkout. A repo with no executable hooks has nothing to bypass. A rejection means the commit was made with hooks skipped, so nothing is pushed or published (a rejection before the draft push means no branch and no pull request). The rejection is treated like a failed check (operator decision 2026-11-10, #22): it enters correction within the shared budget, and the run ends `needs-human` (a contract violation) only if correction cannot fix it. The result is recorded as `hookBypass: { detected, evidence, hookChanges }` in the run state. `hookChanges` lists every model commit that changes hook files or hook config paths (`[{ commit, paths }]`); this is a flag, not a failure, and the edit never loosens the gate. A detected bypass and any hook-file changes are listed in the ended-run report. Limits: a bypass whose commit the hooks would accept is not detected (nothing was violated); hooks outside the listed config paths that a repo reads from the tree are not restored.

Sandcastle 0.14.0 exposes its structured `Output` helper on top-level `run()`, but not on reusable `createSandbox().run()`. Since phases need the same named task worktree, this adapter asks for one `<factory-result>` JSON block and strictly parses it, then the coordinator validates its shape. Sandcastle still supplies process invocation, sandboxing, worktrees, cancellation, logs, and commit identities.

No actual application task, sandbox, or model invocation was made while adding this adapter. A real run requires an operator-reviewed task file, repository path and base commit, branch, model, task-owned auth directory, and deterministic check commands. No pilot project or ticket is selected by this adapter.

The filesystem lease serializes all tasks sharing one state directory. A process crash leaves its lock in place deliberately, so another process cannot silently duplicate work. Inspect the lock owner and process before removing a stale lease by hand. General crash recovery is not implemented.

Recovery limits for runs in independent run repositories:

- A crash during the implementation phase, before its result is recorded, is refused on recovery because finishing it needs a model.
- A stale `active-task.lock` after a crash must be cleared by the operator (see the lease note above).
- `--review-pr` runs are not resumable.
- `--resume-checks` does not publish, matching the legacy behaviour.
- A setup failure after the readiness phase is not marked retryable.
- Publication runs the repository's setup and pre-push hook on the host, outside Seatbelt: see `docs/adr/0001-publication-setup-and-hook-run-host-side.md`.

### Direct implementation run

`run --issue <number> --repo <checkout>` fetches the issue title, body, and comments once on the host, then builds the request in memory. It needs no task file. `--no-writers` runs the complete local workflow without GitHub writes and gives the task a distinct `-dry` id suffix. Issue task IDs are sanitized and shortened deterministically when needed. The implementation branch is derived from the task id and cannot be overridden. `--task <path>` remains available for local tasks; it cannot be combined with `--issue`. The coordinator resolves the repository's `main` tip at run start. Local task files do not require a specification digest.

The issue's title, body and comments are the model's only view of the request. The sandbox cannot read paths on the operator's machine (`~/…`, `/Users/…`), so put any template or file the run needs in the issue, a comment, or the target repository.

When publication writers are enabled, an `implemented` result must include a one-line `prTitle` and a `prBody` with the `/pr` headings. The prompt asks the model to follow the target repository's title convention; the coordinator does not hard-code one repo's convention globally. Missing or invalid text ends `needs-human` with no draft PR. `--no-writers` does not require PR text. The coordinator owns the factory marker, optional issue-closing directive, and commit footer. Model-written bodies that contain factory markers or GitHub issue-closing directives are rejected.

#### Reviewing an existing factory pull request

`--review-pr` currently requires a `--task` file: hand-build one from the issue's title and body (issue #60 tracks removing this requirement).

`--review-pr <number> --repo <checkout>` (with `--task`, `--branch`, runner options as above) starts a run from the pull request's current head, which is recorded as the run's starting commit. The pull request must be open, carry a factory run marker, and live on a `factory/` branch. The run executes the checks on that head, then the final review sequence: fresh review, re-checks of any reviewer commit, a guarded expected-SHA push to the pull request's branch, one review comment, and the ready transition. The reviewer receives the current PR title and body alongside the task and discussion. On edits, the coordinator preserves the original run marker, closing directive, and starting commit while updating the footer's `Head`. If a reviewer commit or final-check correction changes the published head, the body is updated even when its model-written text is unchanged. The reviewer compares against the merge-base of that head and the tip of the pull request's own target branch (fetched from `origin` once, the same fetch that supplies `.factory.json`), so its diff and log are the pull request's changes; the starting commit and every publication guard stay on the head. The run records the target branch, its tip, the merge-base and the head in `pullRequestReview`. A pull request whose diff is empty gets a comment saying there was nothing to review instead of a "final review completed" comment, and still goes ready. The run reports to the pull request itself. It uses the same writer identity rules and cannot be combined with `--no-writers`, `--implement-from-main`, readiness, or resume options. The task id must be new for each such run. A missing update capability is checked before pushing; if GitHub rejects a metadata edit after a successful push, the run fails with the new pushed commit retained in `publication` state and does not mark the PR ready.

A failed review is rescued with a fresh run: `--review-pr <number> --branch <new name>`, which reviews the pull request from its current head. Nothing carries over from the failed run, and in particular the failed reviewer's commit is not part of the new review unless the operator first pushes the saved commit (the `<task branch>-saved-<sha7>` branch the `preserveCommand` created) to the pull request's branch themselves, a separate deliberate step the coordinator never takes. The run's first review therefore starts again from whatever the pull request holds on GitHub.

#### Writer identity

Decision (operator, 2026-11-09): issue #1 is deferred. `run --issue <number>` uses the selected repository and reports to that issue; pull requests are based on `main`, and the draft pull request body carries `Closes #<issue>` so the issue closes when the pull request merges. The run gets the issue reporter, the gh-backed draft PR publication (find by marker, create draft, review comment deduped by marker, mark ready), and a discussion reader that gives the reviewer the issue and pull request discussion in addition to `input.comments` (a read failure is recorded as a `discussion-read-failed` event and does not fail the run). Writers use the scoped credential in the `FACTORY_WRITER_TOKEN` environment variable when set (never passed on the command line; used as `GH_TOKEN` for `gh` and as a git auth header for push); otherwise they fall back to the operator's current `gh` login and ambient git credentials. The identity actually used (`explicit-credential` or `gh-fallback`, plus the `gh` login when resolvable, never the token) is recorded as `writerIdentity` in the run state, the CLI output, and the ended-run report. With `--no-writers` the identity is recorded explicitly as `{ mode: "none" }`, no GitHub writes are made, and the ended-run report is stored in the state (`report.status: "not-published"`, with `report.body`) and printed after the JSON summary. An implementation that raises a question after edits (committed or not) ends `needs-human`, not `failed`: the state keeps the questions, the blocker, and for uncommitted edits a diff summary (`implementationReport.diffSummary`), and the edits stay in the retained worktree. The report always says whether checks were run. Every ended run prints a JSON summary with the phase (`failedPhase` for failures), error, evidence paths, and, for Sandcastle runs, the worktree path and the exact cleanup command. Sandcastle removes a worktree on close unless it has uncommitted changes, so the worktree path and its removal step (`git -C <repo> worktree remove --force <worktree> || true`) are printed only while the worktree is on disk; the command always ends with `git -C <repo> worktree prune; git -C <repo> branch -D <branch> || true`. The steps are independent, so the branch is deleted even when the worktree is already gone, and the steps that can find nothing to do exit quietly so a second run succeeds. A failed run also prints its error on stderr. The ended-run report keeps the model's work whenever the model was invoked and the task branch head moved before the phase failed, whatever the failure (the source-git-data guard, an unreadable result, a post-model check, a model run that threw): the model's summary when its result was readable, the commit it left (for example `Implementation commit` or `Reviewer commit`, marked "(the phase then failed)"), and the task branch at that commit. An unreadable result's error names, by absolute path, the evidence file that holds the model's raw output (`returned.stdout`); an `invalid` one also carries the parse error text and the raw blocks (see "Continuation after a missing result"), and for implementation, correction and review it ends the run without failing it (`needs-human` or, for a review with no commit, `human-review`) instead. That commit exists only on the local task branch, and the cleanup command's `git branch -D` deletes the branch. So the summary also carries `preserveCommand`, printed before `cleanupCommand`, whenever a failed phase (or an implementation, correction or review phase that ended `invalid-result`) saved a commit the remote does not hold. It always saves locally, published or not, and makes no remote write: `git -C <repo> branch <task branch>-saved-<sha7> <saved commit>` (`<sha7>` is the first seven characters of the saved commit). If that branch already exists, it already holds this exact commit and the work is safe. It is not part of the published issue-comment report. The coordinator does not run it. Run it before the cleanup command. When the source-git-data guard fails a phase, the report shows the first 10 changes and a pointer to the full list, which is stored as run evidence (`source-git-diff-attempt-*.json` under the state directory's `evidence/<task id>/`, also listed in the printed `evidence` paths) and never published beyond that path.

The CLI exit code follows the end status (the `status` string in the JSON summary stays the source of truth; the mapping lives in `exitCodeForStatus` in `coordinator/cli-output.mjs`):

| Exit code | End status                                                           |
| --------- | -------------------------------------------------------------------- |
| 0         | `human-review`, `readiness-complete`, `triage`, any completed status |
| 1         | `failed` (also any thrown error)                                     |
| 2         | `checks-failed`                                                      |
| 3         | `needs-human`                                                        |

Every `needs-human` end carries a reason kind in the state field `reasonKind` (distinct from the free-text `reason` detail), and the report words the end by its kind. Exit code 3 is unchanged for every kind.

- `question`: the model asked a product question; the state keeps `questions`, and the report says the run stopped on a product question that needs a human decision.
- `correction-exhausted`: a hook bypass that the shared correction budget could not fix; the report names the bypass and its evidence.
- `invalid-pr-text`: the reviewer's commit changed the pull request but the title or body it returned was missing or unusable; the report shows the recorded `reason` and says nothing was published for that commit. It is not reported as a product question.
- `invalid-result`: the model's result block was still invalid after the resume (implementation, correction, and review with a reviewer commit). The report says the model's result report was unusable and nothing from it was used (the model's code was not judged), then gives the error text, the raw block in a fenced block, the evidence paths, the git head and commits, the check outcome and, for an unpushed head, the preserve and push commands. It never uses the block as the summary, and with no head move it says there is nothing to check or preserve. The CLI summary names the phase, the error and the phase's evidence paths, and prints `preserveCommand` for an unpushed head (none for a pushed one). For a review end the check outcome is "no final checks ran", the report adds that the pull request was left as it was (not edited, not marked ready, no usual review comment) and whether the raw block was posted on it as a comment, and the push command targets the pull request's own branch (the reviewer's commit sits on the published head).

An unreadable review that left **no reviewer commit** is not a `needs-human` end. The factory finished its own steps (the pull request is published and the checks passed on the head); only the structured verdict is missing, so the run ends `human-review` (exit 0, no reason kind) with `state.unreadableReview` set. The report and the CLI summary's `note` say "review result unreadable; raw review posted on the PR; PR left draft" (no PR: "review result unreadable; there is no PR, so the raw review is in this report and the run state only"; a comment that could not be written says so instead of claiming it was posted; a pull request that was not draft is "left as it was"), and add that **exit 0 here does not mean the PR is ready**: the pull request stays draft and is never marked ready. The report also carries the error, the raw review in a fenced block and the evidence paths.

Both unreadable-review ends (decided from git, never from the block) run no final checks, push nothing, and do not edit the pull request, mark it ready or post the usual review comment. When the run has a pull request (writers-on implementation runs and `--review-pr`) they post one comment through `postUnparsedReview`: the raw text fenced and labelled unparsed model output, with marker text neutralised and a fence longer than any backtick run in it, deduplicated by the run-scoped `software-factory-unparsed-review:<task id>` marker so a repeated call adds nothing. Several raw blocks are joined into that one text, each introduced by a `Block <n> of <total>:` line. The comment's outcome is recorded in `state.unreadableReview.comment` (`posted`, `failed` with the error, or `skipped` with no pull request); a failed write never changes the end. With `--no-writers` no comment is posted and the raw blocks stay in the phase's history entry (`invalidResult.blocks`). No summary, choice, head or pull request text is taken from the raw text.

`needs-human` is a run that stopped before the factory finished its own steps, at a point where only a human can decide how to continue; nothing it produced is lost. It differs from `failed` (the factory broke or the work did not happen) and from `human-review` (the success handoff, where the factory finished its own steps). Readiness still keys on `needs-human` plus `state.questions`: a `needs-human` end with no questions is ignored by `readiness publish` and by answer continuation.

Adapters live in `coordinator/gh.mjs` and take an injected command runner; tests use a fake `gh` and never touch GitHub. |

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

Implementation, review, and correction calls get a task-owned `TMPDIR` (`<runtime>/tmp/agent-*`, mode `0700`, removed after the phase) and a `TMPPREFIX` (`<runtime>/tmp/agent-*/zsh-`) through Sandcastle's native agent-provider `env` option. Before the model is invoked, a probe runs `git status` and a zsh heredoc in the sandbox with both settings; the heredoc writes a file and reads its content back. A failing probe fails the phase with an error naming the probe, `TMPDIR`, and `TMPPREFIX`, and the model is not invoked. Read-only readiness keeps Seatbelt's native private `TMPDIR` (the runtime mount is read-only there) and has no probe.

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

Isolation cost: `/private/tmp` is shared host state, so a check command can read and write other processes' temporary files there. It is not task-owned, and the coordinator does not clean it: children remove their own temporary files, and the task-owned `TMPDIR` (still set for every check and agent phase) remains the cleaned-up area for children that honour it. The target worktree is not written to. The credential boundary is unchanged: the sandbox still receives only the task-owned Codex home. The agent temporary settings and preflight probe are unchanged by the check-sandbox change described here.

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

### Continuation after a missing result (2026-11-11, #76)

A model turn that ends without a usable result gets one more turn. The runner reads each turn's output into exactly one of three outcomes (operator definitions, 2026-11-11):

- **missing**: the turn has no `<factory-result>` block (the #78 review ended on an interim message).
- **invalid**: a block is present but its content is not valid JSON (stray text after the object, as in the #37, #39 and `--review-pr 90` reviews), the JSON is the wrong shape for the phase, or the turn holds several blocks. "Invalid" describes the model's report, not its code.
- **valid**: exactly one block holding valid JSON.

Missing and invalid turns are continued; a valid turn is not. A block that parses but has the wrong shape for the phase is invalid too: the runner checks it against the shape the phase prompts promise (`coordinator/result-shape.mjs`: a JSON object, a `result` the phase allows, a non-empty array of non-empty strings in `questions` for a `question`, `summary` and `blocker` strings and `choices` an array when present), so it is resumed once with the validation message in the prompt, in `continuation.reason` and in the evidence. The engine's `normalizeResult` applies the same function to what the runner returns; a rejection there means a runner bug and the run ends `failed` without a resume. `prTitle` and `prBody` keep their own rules. Whatever was read is kept as `resultRead: { kind, error, blocks }` in the turn's phase evidence: `error` is the exact text (the `JSON.parse` message, the validation message, or how many blocks were found), and `blocks` is the raw text of every block found.

Mechanism: the runner calls Sandcastle's `RunResult.resume()` on the first turn's result, exactly once. The prompt depends on the outcome. For a **missing** result it is `You ended without a <factory-result>. Finish the task and emit exactly one <factory-result> block.` For an **invalid** result it says a block was present but could not be used, quotes the actual error text, and asks for exactly one corrected block with no other change to the task: `A <factory-result> block was present but could not be used: <error text>. Emit exactly one corrected <factory-result> block, with no other change to the task.` Resume continues the model's own Codex session, so the model keeps its context; a second Sandcastle iteration (`maxIterations`) would start a fresh run with the same prompt, so it is not used. Resume needs the session file on the host: `captureSessions` is `true`, and `sessionStorage` points both ends at `<codex-home>/sessions`, because the agent's `CODEX_HOME` is mounted at the same path in the sandbox (Sandcastle's default, `~/.codex/sessions`, is not where that Codex writes). `coordinator/continuation-seatbelt.test.mjs` runs this under real Seatbelt with a stand-in `codex` executable. Codex cannot fork a session, and the runner does not fork.

The resumed turn runs inside the same source git guard as the first, in the same sandbox (so the provisioned git hooks apply), with the same agent options (TMPDIR and env), and its own log file `<task>-<phase>-<n>-continuation.log` beside the first. Commits from either turn count as the phase's commits. The result is read from the resumed turn's output only.

Timeout: the idle timeout (`PHASE_TIMEOUT_SECONDS`, 600) applies per turn, because Sandcastle replays the first turn's options for the resume. A phase that gets a resumed turn can therefore take up to about twice as long as one that does not. The value is unchanged.

If the resumed turn is still **invalid**, the runner rejects with `InvalidResultError` (`coordinator/invalid-result-error.mjs`) instead of a generic error. It carries the phase, each turn's read (`turns`: kind, exact error text, raw blocks and the turn's evidence path), and, read from git, the head (only when it moved off the phase's starting head) and the commits the phase made; nothing in it comes from the damaged text. Its message is the generic one and still names the raw-output evidence of each turn, so a phase the engine does not map ends `failed` exactly as before (readiness). For implementation and correction the engine ends the run `needs-human` with reason kind `invalid-result` (exit code 3) instead of `failed`: `failedPhase` stays unset, the phase's history entry has status `invalid-result` and keeps `invalidResult` (`kind`, `error`, `blocks`, and per turn the error, blocks and evidence path) beside the git head as `modelWork` and the phase's commits as `commits` (the report lists them). When the head moved it becomes `currentHead` and the configured checks run on it once (recorded in `checkAttempts`), with no correction cycle; nothing is pushed or published, no draft pull request is created and `prTitle`/`prBody` stay unset. With no head move there is nothing to check or preserve. For review the engine decides from git alone: with a reviewer commit it records that commit as `currentHead` (and as `modelWork`, so the preserve command selects it) and ends `needs-human` (`invalid-result`) without checks, push or any pull request write other than the one raw-block comment; with no reviewer commit it ends `human-review` (see above). Readiness does not handle this end yet: `readiness.mjs` keys on `needs-human` plus `state.questions`, so the typed error still ends `failed` there. A **missing** result after the resume, a resume that throws, and an engine `normalizeResult` rejection still end `failed`.

If the resumed turn also has no usable result (missing), the phase fails as it does without a continuation: the model's commit is kept (`modelWork`), the parse error is the error cause, and the message names the raw-output evidence file of each turn (`<first> (first turn), <second> (resumed turn)`). A turn whose result has no session id to resume (Sandcastle returns no `resume`) is the one exception to "every invalid block is resumed once": it is not resumed, and an invalid block goes straight to the `invalid-result` end described above (a missing block still fails). If `resume()` itself throws (other than an abort, which ends the phase as an abort does in the first turn), the phase fails with an error that says the resume failed, carries the first turn's no-valid-result error as its `cause`, and names the first turn's raw-output evidence file.

Session privacy: after every agent phase the captured sessions tree (`<codex-home>/sessions`, which holds the prompt and the model's output) is made owner-only, directories `0700` and files `0600`, like the other evidence.

Recording: each turn's returned run is its own evidence artifact, together with its `resultRead`. The phase's history entry gets `continuation: { kind, reason, evidence: [first, resumed] }` (`kind` is `missing` or `invalid`; `reason` is the first turn's actual error text), written before the resume starts (with the first turn's evidence only) and completed after it, so a resume that throws still shows that it was attempted. When the phase ends after the resumed turn (the source git guard rejects it, an abort, a failed resume), the resumed turn's returned run is still retained as evidence, or an `unavailable` marker when it returned nothing, and `continuation.evidence` lists both turns. The ended-run summary printed by the CLI lists `continuations` (phase, attempt, kind, reason, absolute evidence paths), and the run report adds a line under the phase in "Phases recorded": "resumed once after its turn had no `<factory-result>` block" for a missing result, "resumed once after its `<factory-result>` block could not be used" for an invalid one, each followed by the actual error text. The actual error text is therefore shown in the resume prompt, in `continuation.reason` (and so in the CLI summary and the report), and in the phase evidence. Evidence paths in the run report are relative to the state directory; the paths in the CLI summary are absolute.

### Sandcastle project isolation and checks-only resume

Sandcastle runs use its native managed named-branch worktree at `<repo>/.sandcastle/worktrees/<branch>` inside the supplied `--repo` checkout; there is no external task clone. If Sandcastle or Seatbelt cannot create that worktree, the run reports the observed error and stops; it does not fall back to another layout. The task branch is created in the checkout at the run's starting commit when absent; a pre-existing branch at another commit is refused.

Seatbelt mounts the task-owned runtime directory, task uv cache, supplied task-owned Codex home, and (read-only) the checkout root's `pyproject.toml`, which uv's ancestor workspace discovery reads from the nested worktree (observed denial otherwise). The factory knows nothing about Python: it builds no virtual environment and requires no Python version file, so a Node-only repo reaches its checks. Check temporary files live in a private (mode 0700) `tmp` directory under the runtime directory, one per check as `TMPDIR`. `UV_CACHE_DIR` points at the task cache. createSandbox hooks are not used for setup (Sandcastle 0.14.0 ignores their exit code and `timeoutMs` and runs them in parallel; the coordinator runs the `.factory.json` setup commands itself through `exec`, see "Setup in the model sandbox"), and nothing relies on their exit/timeout behavior. Before Sandcastle computes its toolchain PATH, the runner resolves Git through `xcrun` and temporarily prefers the Command Line Tools Git binary to avoid xcrun's shared host temp cache under Seatbelt.

Model-free proof of this layout (real Sandcastle and Seatbelt, no model, no credentials): `node coordinator/native-worktree-check.mjs [--output evidence.json]`. It is not part of `node --test coordinator/*.test.mjs`. Recorded run: `docs/evidence/native-worktree-seatbelt-check-2026-11-09.json`. Fixture tests with fake sandboxes are not evidence of OS sandbox access or interpreter activation.

`--resume-checks` is a narrow recovery path for a saved `checks-failed` task. It requires the same task id, base head, spec revision, task content (title and request), coordinator commit/dirty digest, and execution configuration, plus a completed failed check attempt. It resumes at the saved current app head, skips readiness and implementation, and may use the remaining portion of the existing two-cycle correction limit. An optional `--intervention <note>` records the operator's reason for resuming. Human questions and resume actions are recorded in the task event history. Check attempts retain their head, outcome, findings, and attempt-specific diagnostic filenames. If a deterministic check times out or is cancelled, Sandcastle's streaming callback preserves a bounded stdout tail and an error JSON records the head, attempt, reason, and unavailable stderr; stdout truncation is marked explicitly. Questions still end at `needs-human`; after successful checks the ordinary fresh-context review runs against the exact current head and task/spec content. It uses the check commands saved in the run state rather than re-reading `.factory.json`, and refuses mismatched identity or any other saved state, including a state saved before `.factory.json` support. This does not provide general crash recovery or restart of an interrupted model phase.

Terminal `human-review` and `needs-human` states are handoffs. This coordinator has no GitHub adapter, merge operation, deployment operation, or trigger integration.

When a `publication` option (git + tracker seams) is supplied, review is the final step: after the draft PR, the reviewer's resulting commit gets final checks (failures allow corrections within the existing two-cycle budget and deadline, then another check run; persistent failure ends `checks-failed` with the PR still draft). That end also posts one PR comment, best effort. The comment has fixed text and points to the run report, and a per-run marker keeps a repeat from adding a second. No PR, no writers, or any other end posts nothing. A failed write is recorded as a `final-checks-notice-failed` event and does not change the outcome. On success the coordinator pushes with `--force-with-lease` against the last published SHA, posts a review comment (`tracker.postReviewComment`), and marks the PR ready (`tracker.markReady`). A moved remote head refuses the push and the run fails with the PR draft. Merge and deployment stay manual.

# Explore an existing issue

```sh
node coordinator/cli.mjs explore --repo /path/to/checkout --issue 133 --model gpt-6.1 --codex-home /path/to/task-owned-auth --state-dir /path/to/private-state
```

Explore starts only on explicit invocation. It pins the checkout's current HEAD (or an explicit full
SHA supplied with `--starting-commit`) in independent run storage, uses the existing native Sandcastle
sandbox without readiness or triage, and automatically posts a self-contained
issue comment. Each invocation has a fresh run ID and comment. Repository selection is a local
checkout with a GitHub `origin`; the target must be an existing issue, not a pull request.
Sandcastle is the default runner and requires explicit `--model` and task-owned `--codex-home`,
following the existing auth-directory rules. `--runner fixture` is available for injected coordinator
fixtures; an unscripted fixture invocation cannot generate a report.

`--deadline-minutes` accepts integers from 1 to 120, default 30, and bounds context loading,
investigation and publication. Complete originating issue metadata and paginated comments,
including prior factory comments, are passed as data. A conservative 64 KiB UTF-8 context envelope
rejects oversized originating discussion explicitly without truncating it. Read errors and missing
comment pages stop before investigation. A report larger than 60,000 characters is saved but not
published; it is never silently shortened.

The JSON output and private `<run-id>.json` record expose `investigationOutcome` (`complete`,
`inconclusive`, or null), `terminationReason` (`normal`, `deadline`, `interrupted`,
`repository-initialization-failure`, `context-loading-failure`, or `execution-failure`), and `publication.status` (`published`,
`not-published`, `publishing`, `conflict`, or `failed`) separately. A complete finding can establish invalidity or prior
resolution. Complete and inconclusive results exit 0 only with normal termination and successful
publication. All other ends exit 1. Reports include the starting revision and writer identity:
`FACTORY_WRITER_TOKEN` when supplied, otherwise the recorded operator `gh` fallback.

Run context, returned model output, prompt evidence and lifecycle diagnostics are retained privately
beneath the state directory. New runs retain their independent repository and task workspace,
including committed, dirty and untracked work, even after failure or deadline. `runRepository` records
versioned ownership, canonical location, source provenance, pinned SHA, task ref/workspace and last
observed head. Reopening validates ownership, objects and the recorded head without consulting the
source. There is no source fallback, migration, pruning or automatic cleanup. Saved legacy runs
keep their existing behavior. Every new `run` with the Sandcastle runner (`--implement-from-main`,
`--review-pr`, plain `--task <file>`, and `--readiness-only`) creates the same repository through the
engine before the first phase, pinned to the run's starting commit (the task's `input.head` for a
task file), and readiness, implementation, checks, baselines, review, correction, Git guards, the
hook gate, dependencies and sandbox mounts all use it; the source checkout receives no sandbox write
grant. `--task` stays the tracker-independent entry point: it adds no GitHub assumption.

`--retry-setup` is a generic recovery keyed on a saved run's failed-setup state (a failed readiness
attempt proven to have stopped before the model, within the one-retry cap); it no longer requires
`--readiness-only`. For a saved independent run the engine reopens and verifies the recorded repository
(never the source checkout) before changing anything, requires it to still be at the run's head, and
the CLI takes the commands and readiness mode from the saved run rather than from `.factory.json` or
the flags, then retries from readiness. A missing, unsupported or inconsistent repository, or one whose
initialization did not complete, fails naming the retained storage and leaves the state record
untouched. A saved legacy run keeps its source-checkout retry, still matched against the same
task and configuration flags. `--retry-setup` cannot be combined with `--resume-checks`.

Recovery after a checks failure or interruption uses `--resume-checks`. It accepts a saved `checks-failed` state with a matching identity, and also a run
left `running` by a crash or `failed` in a later phase, provided its implementation result is recorded,
its initialization completed and no unexpected source-git change ended it. A task head that moved
ahead of the saved head (a model commit made before the state was saved) is adopted only when it
descends from the recorded head, and is recorded as a `head-reconciled` event; publication records a
`publication-started` event before the push. An interruption before the implementation result was
recorded needs the model again and is refused, keeping its work. The engine first checks that the run record is
self-consistent (the repository's recorded head equals the run's head), then reopens the recorded
repository and its task workspace (never the source checkout, and never a guessed location) and
verifies ownership, independent objects and the exact recorded head; only then does it change the saved
state and resume without readiness or implementation, with the saved setup and check commands. The
runner reopens the preserved task workspace at that head; if it holds uncommitted or untracked work the
open stops with that work untouched. Anything missing, unsupported, interrupted during initialization
or inconsistent fails with a message
naming the retained repository; nothing is deleted, migrated or repaired, and the state record is left
as it was. Saved legacy runs keep their existing recovery behavior. Publication of an independent run reads the intended remote URL from
the source configuration (read only; a remote resolving to the source or run repository is refused),
then pushes from a fresh clean detached checkout of the approved head inside the run storage, so the
target repository's pre-push hook dispatches against that tree. Nothing is fetched back into or
written to the source, the run repository has no remote, and the initial force push, expected-head
leases, ancestry check, remote verification and retry behavior are unchanged. Before the push, the
run's recorded `.factory.json` setup commands (for example `npm run setup`) run host-side in that
checkout, in order, with the writer credential removed from their environment, so the hook finds
its installed dependencies; a failing or timed-out (10 minute) setup stops publication before any push.

Release acceptance (#143): `npm run acceptance` runs `npm run format:check`, `npm test` (the native
model-free isolation, publication and recovery regressions) and then `npm run acceptance:independent`
(`scripts/independent-acceptance.mjs`). The last step needs a clean, committed checkout after
`npm run setup`. It creates an independent run repository at the checkout's HEAD (the pinned source
commit), records an approved head on top of it, and publishes that head to a disposable bare remote (never
the checkout's origin) through the real publication path: the repository's `.factory.json` setup
(`npm run setup`, which needs network or a warm npm cache) and then its own pre-push hook (`npm test`)
run in the publication checkout. A preloaded witness (`independent-acceptance-witness.cjs`) records where
each `node --test` process of the push ran and how it exited, so a hook that did not run the project tests
in the publication checkout fails the gate. A control candidate whose tree adds a failing test must be
rejected by that hook and never reach the remote. It also fails if the source checkout's refs or
configuration changed. It prints JSON evidence (pinned source and approved SHAs, remote head, hook runs,
environment, setup and storage cost). Nothing is bypassed or stubbed; the gate adds no check weakening.
The fixture tests in `independent-acceptance.test.mjs` cover the gate's own logic; they do not satisfy
the criterion, which needs a real `npm run acceptance:independent` pass. The baseline hold failure and the
`/bin/ps` restriction are separate external release blockers, not part of this gate.

Supported inputs are complete non-bare repository roots, including linked worktrees, with the
starting commit available locally. Shallow repositories, submodules and LFS are rejected before
model invocation. Fetching the explicit SHA transfers objects without local hardlinks or alternates;
caller dirty/untracked files and arbitrary local configuration are not copied. Repository-relative
hook configuration and safely reproducible generated hooks retain the existing preparation path;
external/native local hooks that cannot be reproduced fail closed. Failed initialization retains
its recorded intent and any partial storage. Storage accumulates until an operator explicitly cleans it.
Explore creates no delivered fix, commits, pushes, pull requests, tickets, deployments or label changes.

Linked context is selected from explicit references in the originating body and complete discussion,
in appearance order, without following links inside references. The host considers at most 20
distinct candidates and attempts at most 5 supported reads. Supported references are GitHub issue
URLs, `#number` / `owner/repo#number` mentions, GitHub blob document URLs, and relative Markdown
document links (resolved from the repository root at the recorded starting revision). Blob URLs
use a single URL component for the ref; encode slashes in branch names. Linked issues include their
complete discussion. Documents must be complete UTF-8 text, not binary files.

The separate linked-context allowance is 8 KiB per reference and 24 KiB total of serialized data;
it never displaces the mandatory originating discussion. Oversized references are omitted whole.
Unsupported external sites, inaccessible references, excess candidates and exhausted budgets are
disclosed in saved `linkedContext` and in normal, partial and deadline failure reports. Additional
candidates beyond 20 are disclosed by count. This bounds selection rather than claiming exhaustive
relevance: the investigator must identify references actually considered and qualify material
omissions, including links within references that were not followed. The prompt receives reference
data through native arguments, forbids further external traversal, and requires relevant repository
inspection. The host ledger records full reads supplied to the investigator; it does not prove
that the model considered every supplied fact. Publication retry retains this original context
record and report without reloading references.
The report records baseline commands and expected/observed behavior separately from each material
modified condition. Experiments include inline commands, relevant changes/snippets (even when
reverted), expected and observed results, and supplementary artifact references. Essential evidence
remains readable in the issue comment. Missing material evidence and its effect on conclusions are
explicit; missing or unsafe artifact references receive an additional qualification from the host.

The investigator saves patches, relevant command output and useful supporting artifacts before
reverting in `runtime/<run-id>/explore-evidence`, within the existing private runtime mount. Saved
state exposes `evidenceDirectory` and `experimentalEvidence`; the latter names the private JSON
record of the starting revision, baseline, experiments and evidence limitations. These survive
experimental worktree disposal, deadlines and publication failures. Completed records and retained
files are owner-only. Only relative regular-file references within that directory are recognized;
symlinks and paths outside it are disclosed as unavailable, never imported into a report. This is
material evidence capture, not an exhaustive command recorder or verification of artifact contents
or factual claims. Draft reports use the same baseline/experiment fields, so a deadline partial
keeps the evidence and qualifications, and publication retry uses the retained report unchanged.

At meaningful milestones the investigation saves standalone numbered JSON drafts under
`runtime/<run-id>/explore-drafts` in the private state directory, using an atomic rename after each
complete write. The saved record names that directory. At the deadline, investigation is aborted
and its sandbox closed. The latest usable draft is published prominently marked **PARTIAL —
deadline-terminated**; malformed, incomplete or oversized drafts do not replace an earlier usable
draft. If none exists, a clear failure notice is published instead. No rescue investigation runs.
The host gives this deadline publication a separate 30-second window with a fresh signal, including
writer identity resolution. The saved `report` and `latestDraft` (when available) survive publication
failure. Deadline termination always exits 1, even after successful publication; it never establishes
a completed investigation outcome. A deadline during an already-started final publication records
its failure without attempting another write.

Retry publication of a saved run without investigating again:

```sh
node coordinator/cli.mjs explore publish --repo /path/to/checkout --issue 133 --run-id explore-<saved-uuid> --state-dir /path/to/private-state
```

Use the `runId` from the saved JSON and the same repository, issue and state directory. No model,
runner or auth directory is needed. The retained report is published verbatim. The command loads
all comment pages and reconciles the stable run marker before attempting a write, including when
an earlier write was accepted but its response was lost. A matching comment is confirmed without
another write. Duplicate markers, a changed body, or a removed previously confirmed comment produce
an explicit `conflict`; comments are never updated or overwritten. An edited earlier run does not
block a fresh Explore invocation and its separate comment.

Writer identity is retained. A new write requires the same recorded credential mode and login;
restore that identity if the command reports an identity change. Credentials stay host-side under
the existing writer policy. Reconciliation of an existing comment can use the current reader identity.
Publication intent and attempt count are saved before each write. A retry has a 30-second host-side
publication window and reuses the existing task lease. Failures retain the report, identity and known
comment ID. Investigation outcome and termination reason are preserved: publishing a deadline
report still exits 1, while a normally completed investigation with confirmed publication exits 0.

Structured sections require usable text but cannot mechanically prove the model's evidence or
conclusions. Richer experiment evidence (#136) and bounded linked context (#137) are separate follow-ups.
