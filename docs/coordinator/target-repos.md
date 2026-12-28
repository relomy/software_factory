How a repository the factory works on declares its setup and check commands, and its handoff tier rules, in `.factory.json`.

## `.factory.json`

A run takes its commands from `.factory.json` at the root of the source repository, read from a commit (never the working tree) and, for Implement and Review, strictly validated before any writer, phase runner, worktree or sandbox is created. Explore uses only `setup`, but it validates the whole file too and degrades instead of refusing ([explore.md](explore.md#setup)). No command-line option supplies check commands.

```json
{
  "setup": ["npm ci"],
  "checks": ["npm test", "npm run lint"]
}
```

- The file is a JSON object with only `setup`, `checks` and `handoff`. `checks` is required: a non-empty array of non-blank strings. `setup` is optional: an array of non-blank strings. `handoff` is optional ([Handoff tier rules](#handoff-tier-rules)).
- For Implement and Review, a missing or invalid file ends the command with a non-zero exit and a message naming the file, the short commit and the field. No run state is written and nothing is written to GitHub. Explore does not end this way: for a missing file it runs with no setup and adds nothing, and for an invalid or unreadable one it runs with no setup and adds a limitation ([explore.md](explore.md#setup)).
- Setup commands are recorded in the run state (`executionConfig.setupCommands`). Check commands feed the phase runner, the prompts' `{{checks}}` and `executionConfig.checkCommands`. `executionConfig.factoryConfigCommit` records the commit the file was read from.
- The model's own commits never change a run's commands or handoff rules: they are fixed at the starting commit.

Which commit the file is read from:

| Invocation                          | Commit                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue` (implement from main) | the tip of `main`                                                                                                                  |
| `run --task <file> --repo`          | the task's `input.head`                                                                                                            |
| `run --review-pr`                   | the tip of the pull request's target (base) branch, fetched from `origin`; never the PR head (the checks still run on the PR head) |
| `run --resume-checks`               | not re-read: what the run state saved is used; a state with no `setupCommands` or no check commands is refused                     |
| `explore`                           | the run's pinned starting commit (the checkout's HEAD, or `--starting-commit`), validated whole, `setup` used only                 |

The fixture runner without `--repo` loads nothing.

## Handoff tier rules

The optional `handoff` object tightens or widens which of the repository's implement runs end `fast-lane` ([GLOSSARY.md](../../GLOSSARY.md), "Handoff tier"). `coordinator/handoff-tier.ts` holds the rules.

The built-in sensitive paths are `.github/workflows/**`, `coordinator/prompts/**`, `docs/adr/**`, `GLOSSARY.md`, `**/AGENTS.md`, `**/CLAUDE.md` and `.factory.json`.

```json
{
  "checks": ["npm test"],
  "handoff": {
    "lineLimit": 80,
    "lintConfigPaths": [".oxlintrc.json", "lint/**"],
    "sensitivePaths": ["src/auth/**", "**/*.pem"]
  }
}
```

| Field             | Default | Meaning                                                                                                              |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `lineLimit`       | 50      | A change of this many added plus deleted lines, or more, is `full-review`. A positive whole number.                  |
| `lintConfigPaths` | none    | A change whose every changed path matches is not held to the line limit. It waives nothing else. Empty turns it off. |
| `sensitivePaths`  | none    | Added to the built-in sensitive paths, which cannot be removed.                                                      |

Patterns are globs matched against the whole repository path (`path.matchesGlob` syntax), and `*` and `**` also match dot files. Name a folder's contents as `folder/**`; `folder/` matches nothing. An unknown field in `handoff` is refused like any other invalid `.factory.json`. A run records the rules in `executionConfig.handoff`.

A run that published nothing has no changed files, so it is `full-review`. When the reviewer committed, the reason names the files and line counts if each such commit builds on the head it reviewed with no merge in between and its diff can be read, and adds a compare link when those commits form one chain on a published pull request; otherwise it is "the reviewer committed a change". The wording of the reason never changes the tier.

## Setup semantics

`setup` runs in every sandbox a run opens: model, checks, baseline and, for a browser review, review (see [sandbox-boundaries.md](sandbox-boundaries.md)). Explore runs it in its model sandbox only and never opens a checks or baseline sandbox ([explore.md](explore.md#setup)).

- When: in file order, one command at a time. In the model sandbox, right after it is created and before any model call. In every checks sandbox, before that attempt's check commands. In the baseline checks sandbox, before the baseline's check commands. In the review sandbox of a browser review, when it opens. A checks sandbox is created fresh for every checks attempt (including the final checks after the reviewer's commit), so setup re-runs against the current head, for example after a correction that fixes a lockfile. Empty or absent `setup` runs nothing.
- Shared worktree: the model and checks sandboxes share the task workspace, so files setup writes there are visible to later commands in both. The baseline sandbox has its own worktree at the starting commit and gets its own setup run.
- Idempotent: setup runs again in the same worktree for each checks attempt, so a second run on an already set-up tree must succeed.
- Gitignored artifacts: a setup that leaves tracked or unignored changes in the new worktree is refused with a message saying so (a non-retryable failure; the worktree and branch are discarded). `node_modules` and `.venv` are normally ignored already.
- Limit: each setup command and each check command has the same five-minute limit (`COMMAND_TIMEOUT_MS`). A command that exits non-zero or exceeds it stops the rest of setup and closes that sandbox. A timeout keeps the stdout lines printed before it (stderr is not available); with none, the report and finding say that no output was captured.
- Setup runs through `exec`, not Sandcastle's `createSandbox` `hooks.sandbox.onSandboxReady`: on Seatbelt with 0.14.0 that hook ignores a non-zero exit, ignores `timeoutMs` and runs entries in parallel.

Failures:

- Model sandbox failures occur on the starting commit. For Implement and Review, the run ends `checks-failed` (exit code 2) before any model call. The report names the failing command and its outcome. For a uv Git fetch failure with a hint, it shows the hint and advises checking dependency access and retrying. For other failures, it reports that main is red and advises fixing main before rerunning. `--resume-checks` requires a completed failed check attempt. An Explore run does not end this way: a failed setup degrades to reading only ([explore.md](explore.md#setup)).
- Checks or baseline sandbox failures stop setup before any check command runs. The failed result has one finding that begins with `setup exited with code N: <command>` or `setup timed out after Nms: <command>`, followed by the hint when present or the captured output when available. The structured `setupFailure` carries `command`, `exitCode`, `timedOut`, `output`, and optional `timeoutMs` and `hint`. Attribution treats `setup` as a pseudo-check and reads `setupFailure` for `baseline-setup-failed` evidence. See [check attribution](run-lifecycle.md#check-attribution).
- When setup recognizes a uv Git fetch failure for an origin without a prepared input, it adds a safe `hint` and stores an empty `output` in `setupFailure`. Setup findings, run reports and publication setup errors show that hint with the command and its outcome. Failures for prepared origins retain the usual output.

## The diff base (`FACTORY_DIFF_BASE`)

Every setup and check command in a sandbox (model, checks, baseline and review), and every setup command that publication validation re-runs, sees `FACTORY_DIFF_BASE`, the full SHA of the run's **diff base** ([GLOSSARY.md](../../GLOSSARY.md)), the commit the run's change is measured from. The run repository has no remote, so `origin/main` never resolves there; use this variable where CI compares against a base (`git diff "$FACTORY_DIFF_BASE"...HEAD`).

| Run kind                                | `FACTORY_DIFF_BASE`                                                                                                                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run --issue`, `run --task`             | the starting commit                                                                                                                                                                                         |
| `run --review-pr`                       | the merge-base of the pull request head and its target branch tip, the base the review compares against; never the PR head (the starting commit there)                                                      |
| `update-branch`                         | the base branch tip that was merged in, the same in the checks on the merge commit, their setup commands and the conflict phase; after the merge it is the merge-base a Review of the pull request computes |
| `--resume-checks`, publication recovery | the same value as the run it recovers: a review run's saved merge-base (unset when that is unknown), otherwise the saved or task-file starting commit                                                       |

- It is one value for the whole run: the same in every sandbox, on every correction attempt and on `--resume-checks`. On an implement run the baseline's diff against it is empty; on a review run it is the pull request's own change.
- When the factory cannot determine it, the variable is unset, never guessed, and the run continues. A repository that needs it opts in with `${FACTORY_DIFF_BASE:?}`, so a missing value fails the command loudly instead of letting a check pass without checking anything:

```json
{
  "checks": [
    "base=${FACTORY_DIFF_BASE:?} && QUALITY_BASE_REF=$base bin/check-quality.sh"
  ]
}
```

- Publication validation, which re-runs setup in its own Seatbelt validation repository ([ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md)), sets it too, to the value the run's sandboxes saw, so a setup command that requires it passes there as it did in the sandboxes. The repository's pre-push hook runs in that same environment and sees it as well. A run with no determinable value publishes without it.
- The hook gate runs repository hooks, not `.factory.json` commands, and never sets it.
- The model's agent sees the variable too, as it sees the starting commit in its prompt.
- Internal, not a contract: the attribution baseline branch (`<task branch>-baseline`) and the detached checkout at the run repository's root. Their names and existence may change without notice; read `FACTORY_DIFF_BASE` instead.
- A repository that does not reference the variable behaves exactly as before.

## Package managers

A source repository may use any package manager; its `setup` is its own command and the factory does not read its lockfile.

- A pnpm 12 source repository needs nothing extra in sandboxes: `XDG_RUNTIME_DIR` is set for every sandbox ([sandbox-boundaries.md](sandbox-boundaries.md#temporary-directories)), and publication setup exports `pnpm_config_ignore_scripts` ([ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md)).
- The host's standalone pnpm is the one sandboxes run. Pin the repository's pnpm exactly to the host version or set `pmOnFail: error`, so a mismatch fails at once instead of downloading another pnpm in every sandbox.
- A .NET repository gets, in every sandbox, task-owned `DOTNET_CLI_HOME` and NuGet cache paths ([sandbox-boundaries.md](sandbox-boundaries.md#environment-mounts-and-auth)), and a `dotnet` shim first on `PATH` that runs `restore`, `build`, `test`, `publish`, `pack`, `clean` and `msbuild` with `-m:1 -nodeReuse:false -p:UseSharedCompilation=false` ([sandbox-boundaries.md](sandbox-boundaries.md#dotnet-and-msbuild-nodes)). Without them a multi-project build hangs silently, because MSBuild's worker nodes cannot bind under the denied `/tmp`. A flag you pass yourself (`-m`, `-nr`, `-p:UseSharedCompilation`) is kept. A file-based app (`dotnet build x.cs`) is run without `-m:1 -nodeReuse:false` and with the sandbox's `HOME` as its macOS user home ([sandbox-boundaries.md](sandbox-boundaries.md#file-based-apps)); the shim does not change `dotnet run x.cs`, so it gets no user home. `dotnet test` gets the same user home, for a test that builds a script itself; such a nested `dotnet` bypasses the shim, and every sandbox sets `UseSharedCompilation=false` for it ([sandbox-boundaries.md](sandbox-boundaries.md#a-dotnet-that-a-test-starts)). `dotnet run` is not changed and still hangs when it must build several projects: run `dotnet build`, then `dotnet run --no-build`. Each task's first `dotnet restore` downloads its packages, so it needs the network and may be slower than a warm host.
- A stale host pnpm shows as `ERR_PNPM_BAD_PM_VERSION` in a setup failure. The model-sandbox report for it says main is red and to fix main, so read the setup output before fixing main. Check the host as in [the pnpm pin](../../coordinator/README.md#the-pnpm-pin).

## Trust boundary

Check and setup commands are shell commands that run in the sandbox. They come from the repository's history (the starting commit, or the pull request's base branch tip for `--review-pr`), never from the model, the task text or the command line. Review changes to `.factory.json` carefully, because merging one changes what later runs execute.

Publication runs the recorded setup commands again in a disposable Seatbelt validation repository. See [ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md). Transport uses the independent run repository described in [ADR 0006](../adr/0006-independent-run-repository-no-source-fallback.md).

## Advice for repository owners

This is not enforced by code: make `checks` match the CI jobs required to merge, so a factory pull request that passes the factory's checks does not fail CI. This repository follows it: its CI runs `format:check` and `npm test` (see `.github/workflows/ci.yml`). Its `.factory.json` lists `format:check` and, in place of `npm test`, `npm run test:contract`, the contract test files listed in `package.json`; the full suite stays in CI because it ran about three times per pull request and once passed the five-minute check limit (#1169).

A check child that scrubs its environment and runs from `/` should pass `TMPDIR` through to its own children; see [ADR 0004](../adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md).

## Private Git dependencies

For operator-provisioned private Git dependencies in `uv.lock`, see [Private Git setup for sandbox runs](private-git-setup.md).
