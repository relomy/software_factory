How a repository the factory works on declares its setup and check commands in `.factory.json`.

## `.factory.json`

A run takes its commands from `.factory.json` at the root of the source repository, read from a commit (never the working tree) and strictly validated before any writer, phase runner, worktree or sandbox is created. No command-line option supplies check commands.

```json
{
  "setup": ["npm ci"],
  "checks": ["npm test", "npm run lint"]
}
```

- The file is a JSON object with only `setup` and `checks`. `checks` is required: a non-empty array of non-blank strings. `setup` is optional: an array of non-blank strings.
- A missing or invalid file ends the command with a non-zero exit and a message naming the file, the short commit and the field. No run state is written and nothing is written to GitHub.
- Setup commands are recorded in the run state (`executionConfig.setupCommands`). Check commands feed the phase runner, the prompts' `{{checks}}` and `executionConfig.checkCommands`. `executionConfig.factoryConfigCommit` records the commit the file was read from.
- The model's own commits never change a run's commands: they are fixed at the starting commit.

Which commit the file is read from:

| Invocation                          | Commit                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue` (implement from main) | the tip of `main`                                                                                                                  |
| `run --task <file> --repo`          | the task's `input.head`                                                                                                            |
| `run --review-pr`                   | the tip of the pull request's target (base) branch, fetched from `origin`; never the PR head (the checks still run on the PR head) |
| `readiness`, `run --readiness-only` | not read: read-only readiness neither requires nor reads the file                                                                  |
| `run --resume-checks`               | not re-read: the commands saved in the run state are used; a state with no `setupCommands` or no check commands is refused         |

The fixture runner without `--repo` loads nothing.

## Setup semantics

`setup` runs in all three sandboxes (model, checks, baseline; see [sandbox-boundaries.md](sandbox-boundaries.md)).

- When: in file order, one command at a time. In the model sandbox, right after it is created and before any model call. In every checks sandbox, before that attempt's check commands. In the baseline checks sandbox, before the baseline's check commands. A checks sandbox is created fresh for every checks attempt (including the final checks after the reviewer's commit), so setup re-runs against the current head, for example after a correction that fixes a lockfile. Empty or absent `setup` runs nothing.
- Shared worktree: the model and checks sandboxes share the task workspace, so files setup writes there are visible to later commands in both. The baseline sandbox has its own worktree at the starting commit and gets its own setup run.
- Idempotent: setup runs again in the same worktree for each checks attempt, so a second run on an already set-up tree must succeed.
- Gitignored artifacts: a setup that leaves tracked or unignored changes in the new worktree is refused with a message saying so (a non-retryable failure; the worktree and branch are discarded). `node_modules` and `.venv` are normally ignored already.
- Limit: each setup command and each check command has the same five-minute limit (`COMMAND_TIMEOUT_MS`). A command that exits non-zero or exceeds it stops the rest of setup and closes that sandbox. A timeout keeps the stdout lines printed before it (stderr is not available); with none, the report and finding say that no output was captured.
- Read-only readiness never runs setup (the runner refuses setup commands when read-only).
- Setup runs through `exec`, not Sandcastle's `createSandbox` `hooks.sandbox.onSandboxReady`: on Seatbelt with 0.14.0 that hook ignores a non-zero exit, ignores `timeoutMs` and runs entries in parallel.

Failures:

- Model sandbox: setup runs on the starting commit, so a failure is a red main by construction. The run ends `checks-failed` (exit code 2) with the "Main is already red" report naming `setup`, the starting commit and the failing command, and no model call happens. `--resume-checks` cannot recover it (it needs a completed failed check attempt); re-run after fixing main.
- Checks or baseline sandbox: setup is one pseudo-check named `setup` in the checks result. A failure yields a `failed` result with a single finding `setup exited with code N: <command>` (or `setup timed out after Nms: <command>`) followed by its output, and no check command runs. The result also carries the structured `setupFailure` `{ command, exitCode, timedOut, timeoutMs, output }`, which attribution reads for the `baseline-setup-failed` evidence; `setupFinding` in `coordinator/task-sandboxes.mjs` builds the finding text. Positional `check-NN` names are unchanged. Attribution treats `setup` like a check (see [run-lifecycle.md](run-lifecycle.md#check-attribution)).

## Trust boundary

Check and setup commands are shell commands that run in the sandbox. They come from the repository's history (the starting commit, or the pull request's base branch tip for `--review-pr`), never from the model, the task text or the command line. Review changes to `.factory.json` carefully, because merging one changes what later runs execute.

Publication runs the recorded setup commands again, host-side and outside Seatbelt; see [ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md). Runs and publication use an independent run repository with no fallback to the source repository: [ADR 0006](../adr/0006-independent-run-repository-no-source-fallback.md).

## Advice for repository owners

This is not enforced by code: make `checks` match the CI jobs required to merge, so a factory pull request that passes the factory's checks does not fail CI. This repository follows it: its CI runs `format:check` and `npm test` (see `.github/workflows/ci.yml`), and its `.factory.json` lists both.

A check child that scrubs its environment and runs from `/` should pass `TMPDIR` through to its own children; see [ADR 0004](../adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md).
