What the Seatbelt sandboxes mount, which guards protect the repositories around them, and what evidence a run keeps.

Native close performs best-effort process-group cleanup. A detached child can
survive lease release or coordinator death and retain sandbox grants, including
network and accessible credentials. Separate state directories do not share a
lease; checks additionally expose host `/tmp`. Session capture and private
directory deletion can race a surviving writer, so a copy is not proof of a
complete final snapshot. The observed counterexample established survival, not
prevalence or subsequent harm. Actual close errors and timeouts retain the lease,
work and evidence; inspect the execution before manual recovery. See
[ADR 0008](../adr/0008-native-cleanup.md).

## Repositories and sandboxes

Every new `run` with the Sandcastle runner creates an independent run repository through the engine before the first phase, pinned to the run's starting commit. Implementation, checks, baselines, review, correction, git guards, the hook gate, dependencies and sandbox mounts all use it; the source repository receives no sandbox write grant, and a run never falls back to it. A legacy run (saved before run repositories, so its state has no `runRepository`) keeps its source-repository behavior.

Run state names the starting commit `startingCommit`; code and prompt arguments name it `baseCommit`. [Direct implementation run](run-lifecycle.md#direct-implementation-run) says which commit `run --issue` takes. For a task file it is the task's `input.head`, for `--review-pr` the pull request's current head, and an `update-branch` run starts from the pull request head.

Supported inputs are complete non-bare repository roots, including linked worktrees, with the starting commit available locally. Shallow repositories, submodules and LFS are rejected before model invocation. Fetching the explicit SHA transfers objects without local hardlinks or alternates; dirty and untracked files and arbitrary local configuration are not copied. Repository-relative hook configuration and safely reproducible generated hooks are prepared (see "Git hooks in the model sandbox"); external or native local hooks that cannot be reproduced fail closed. Failed initialization retains its recorded intent and any partial storage. Storage accumulates until an operator cleans it with `node coordinator/cli.ts prune` ([coordinator/README.md](../../coordinator/README.md#pruning-retained-run-storage)); only a published engine run's or a successfully finished Explore run's regenerable dependency output and its `cache/<task>` are removed automatically, when it ends (#1154, #1333); `prune` also removes an unsuccessful run's dependency output and cache, and a successful run's `agent-*` and `check-*` temp folders, once the run ended more than 5 days ago (#1531). `prune --clean-checkouts`, off by default, also deletes from an old successful run's checkout the working files its `.git` holds (#1562).

The run repository records versioned ownership, canonical location, source provenance, the pinned SHA, the task ref and workspace, and the last observed head (`runRepository` in run state). Reopening validates ownership, objects and the recorded head without consulting the source repository. Runs retain the repository and task workspace, including committed, dirty and untracked work, even after failure or deadline.

The task workspace is a Sandcastle named-branch worktree of the run repository. If Sandcastle or Seatbelt cannot create it, the run reports the observed error and stops. The task branch is created at the starting commit when absent; a pre-existing branch at another commit is refused.

`coordinator/task-sandboxes.ts` opens one task workspace and, on it, Sandcastle sandboxes that differ only in the options `optionsFor(scope)` returns and, for `review`, what its grant adds:

- `model`: serves every model phase and the runner's git and status reads.
- `checks`: opened fresh for each checks attempt (`withChecks`) and closed afterwards; serves the check commands and adds the host `/tmp` mount (see [ADR 0004](../adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md)).
- baseline (`withBaselineChecks`): a checks sandbox on its own throwaway worktree at the starting commit.
- `review` (`withReviewSandbox`): opened only for an opted-in review, standalone or inside an implementation run, and closed after it, or by the host when the run's deadline passes. It is the one sandbox with an added Seatbelt rule, for Chromium's Mach rendezvous names ([browser-validation.md](browser-validation.md)).

`model` and `review` grant the same test-running access. `/bin/ps` runs in neither: it is setuid root, and Seatbelt refuses to execute a setuid binary under any profile, so no sandbox option can grant it. This repository's unit runner therefore prints that its leftover-process sweep is unavailable and still runs the tests. A leftover can live until the run ends, when the coordinator's host sweep covers it, with the [documented misses](browser-validation.md#deadlines-and-cleanup).

dotnet and NuGet default to writable paths under the home directory, which is denied. Every sandbox sets `DOTNET_CLI_HOME`, `NUGET_PACKAGES`, `NUGET_HTTP_CACHE_PATH` and `NUGET_PLUGINS_CACHE_PATH` to `<task cache>/dotnet/{cli-home,nuget-packages,nuget-http-cache,nuget-plugins-cache}`, inside the already-writable task cache directory (no mount added, same per-task lifetime as the uv cache), and `DOTNET_SKIP_FIRST_TIME_EXPERIENCE`, `DOTNET_NOLOGO` and `DOTNET_CLI_TELEMETRY_OPTOUT` to `1`. `DOTNET_USE_POLLING_FILE_WATCHER=true` makes .NET poll instead of using FSEvents: the profile has no FSEvents grant, the denied lookup is silent, and a `WebApplicationFactory` host's config watcher then spins until the hang timeout kills the test host (#1046). The profile is not widened; granting FSEvents is a separate decision if polling proves too slow. The variable is inert for non-.NET tools. Each task's first restore downloads its packages again; a cache shared across runs is [#953](https://github.com/relomy/software_factory/issues/953). `coordinator/check-temp-seatbelt.test.ts` (macOS, needs dotnet) restores a package-free project with the home denied and checks the CLI home was written; it does not exercise package download, so the NuGet packages and http-cache paths and the network are not covered.

### GNU sed

Models write GNU `sed`, and a macOS workspace has the BSD one (`sed -i 's/a/b/' f` fails; `sed -i -E` leaves an `f-E` backup). The model and review sandboxes, where an agent runs commands, get Homebrew's `/opt/homebrew/opt/gnu-sed/libexec/gnubin` first on `PATH`, added with the same swap as the shim (`sandboxToolPath` and `agentToolPath` in `task-workspace.ts`). The directory holds only `sed`, so no other tool changes. The checks, baseline and publication-validation sandboxes do not get it: they run a repository's scripts with the `sed` a plain Mac has, so a GNU-only script fails here as it would elsewhere. When the directory does not exist, `PATH` is left alone, one line says GNU `sed` is missing, and the run goes on; the prompt then tells the model to use the BSD form (`coordinator/prompts/workspace-rules.md`). The directory is read through the profile's existing read-only Homebrew access; nothing is widened. A new host needs `brew install gnu-sed` (the factory user shares `/opt/homebrew`, [ADR 0016](../adr/0016-factory-runs-execute-as-the-factory-user.md)). `coordinator/gnu-sed-seatbelt.test.ts` runs `sed -i 's/a/b/' f` in the real model profile and checks the result and that no backup is left; it is skipped where `gnu-sed` is not installed, Seatbelt is unusable or the Command Line Tools Git is unavailable.

### dotnet and MSBuild nodes

MSBuild worker nodes bind a socket at `/tmp/MSBuild<pid>`, and on .NET 11 `dotnet build` also uses a build server at `/tmp/MSBuildServer-<hash>`. Only checks mounts `/tmp` ([ADR 0004](../adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md)), so in any other sandbox a multi-project `restore`, `build` or `test` hangs silently until its time limit, and no environment variable or `Directory.Build.rsp` cures it. The profile allows network, which includes Unix sockets, so a sandboxed client could also join a node or build server started outside. The coordinator keeps ADR 0004 (no `/tmp` mount, no profile change) and instead:

- puts a `dotnet` shim (`coordinator/dotnet-shim.sh`, copied to `<task cache>/dotnet/bin` by `installDotnetShim`) first on the host `PATH` while a sandbox opens, where the Git tool's directory is added, because Seatbelt takes a sandbox's `PATH` from the host's. Every sandbox gets it as it opens (model, checks, baseline and review, each when it opens), and host-side coordinator commands never see it, since the swap is undone after the open. The publication-validation sandbox (setup and the pre-push hook, also without `/tmp`) gets the shim and the dotnet variables too: its setup and hook scripts put the shim first on `PATH`. A repository without .NET never runs it.
- has the shim add `-m:1 -nodeReuse:false -p:UseSharedCompilation=false`, right after the subcommand and so before any `--`, to `restore`, `build`, `test`, `publish`, `pack`, `clean` and `msbuild` only (a file-based app is the exception [below](#file-based-apps)). Everything else passes unchanged: `run`, `tool`, `format`, `nuget`, `new`, `--version`, `--info`, `dotnet <dll>`, `dotnet csharpier`. `dotnet run -m:1` would forward the flag to the program.
- keeps a flag the caller passed (`-m`, `-maxcpucount`, `-nr`, `-nodeReuse`, `-p:UseSharedCompilation`, in any case, with `-`, `--` or `/`).
- `exec`s the real `dotnet` (the first one on `PATH` that is not the shim), so exit codes, signals and arguments with spaces survive; with none it exits 127 with a message.
- sets `MSBUILDDISABLENODEREUSE=1` in every sandbox, so no node outlives its build. The variable alone does not cure the hang; the shim's flags do.
- sets `UseSharedCompilation=false` in every sandbox, which MSBuild reads as the property, so a build the shim never sees sends no compile to a compiler server started outside ([below](#a-dotnet-that-a-test-starts)).

`dotnet run` still hangs without `/tmp` when it has to build several projects. Run `dotnet build`, then `dotnet run --no-build`. A single-node build is slower: a warm full Release build took 4.1 s by default and 6.8 s with the flags. `coordinator/dotnet-seatbelt.test.ts` (macOS, needs dotnet) runs a package-free multi-project solution in the real profile without `/tmp`, and checks that a sandboxed build does not connect to a node or build server started outside.

#### File-based apps

`dotnet build x.cs` and its kin ([#336](https://github.com/relomy/FantasyFootballTracker/issues/336) ran one from a verify script) need two things from the shim. It detects a file-based app narrowly: the subcommand is `restore`, `build`, `publish`, `pack` or `clean` (the only ones dotnet gives a script to), and the one argument before `--` that is neither an option nor an option's value is an existing `.cs` file. An option the shim does not know as a flag is taken to have a value, so a script right after it keeps the node flags and fails with MSB4025; put the script first. dotnet also takes a file that starts with `#!` and has no `.cs` suffix; the shim does not detect that one. For a file-based app the shim:

- leaves out `-m:1` and `-nodeReuse:false`, either of which makes dotnet read the script as a project file (MSB4025). `-p:UseSharedCompilation=false` and `MSBUILDDISABLENODEREUSE=1` stay. The build contacts no MSBuild node or build server.
- creates `$HOME/Library/Application Support` and sets `CFFIXED_USER_HOME=$HOME`, unless the caller set one; `dotnet test` gets the same ([below](#a-dotnet-that-a-test-starts)). .NET puts a script's build output under the macOS user home, which it does not take from `HOME` and which the sandbox denies; without this it stops with `Unable to determine a temporary directory path`. If the directory cannot be created the shim says so and sets nothing.

The user home is the sandbox's own `$HOME`, not the task cache: the task cache is writable by the model, checks, baseline and review sandboxes, so output one of them wrote could be reused by another, and a build that finds newer output skips the compiler. A check then passed on a script that no longer compiled. Each sandbox has a private `$HOME`, and each checks attempt opens a new sandbox. `coordinator/dotnet-seatbelt.test.ts` restores and builds a script in the real profile on .NET 10 and 11 (a major that is not installed is reported as skipped), and checks that a checks sandbox does not reuse the model sandbox's output. The shim does not change `dotnet run x.cs`, so it gets no user home.

#### A `dotnet` that a test starts

A test that starts `dotnet build x.cs` with `Process.Start("dotnet")` does not reach the shim. .NET looks for a program name beside the running executable before it searches `PATH`, and a test host runs as `dotnet tests.dll`, so it finds the real `dotnet` next to itself. The nested build gets no flag from the shim and only inherits the environment:

- `CFFIXED_USER_HOME`: the shim sets it for `dotnet test` as it does for a file-based app, with the same `$HOME` and the same rule for a value the caller set. All of `test`'s flags stay. In the test processes, .NET's `ApplicationData`, `LocalApplicationData`, `Personal` and `Desktop` folders are then inside the sandbox's `HOME`; `UserProfile` does not change (seen on 11.0.101).
- `MSBUILDDISABLENODEREUSE=1`: keeps a nested build off MSBuild nodes and build servers started outside.
- `UseSharedCompilation=false`: nor a compiler server. The first variable does not cover that one.

`coordinator/dotnet-nested-seatbelt.test.ts` runs such a script build in the real profile on .NET 10 and 11, with a stand-in test project that needs no package, and checks that it sends no compile outside. A script build asked for no MSBuild node or build server even without the variable.

Limits:

- `dotnet run` is not changed by the shim. Neither `dotnet run x.cs` nor a program it runs gets the user home from it, and the same holds for any `dotnet tests.dll` started without `dotnet test`.
- A nested build gets no `-m:1`, so a test that builds a multi-project solution can still hang without `/tmp`, as [above](#dotnet-and-msbuild-nodes).
- A project that sets `UseSharedCompilation` itself overrides the variable in a nested build. The shim's `-p:` argument still wins for a build that goes through it, unless the caller passed their own.
- Neither variable stops a command that connects to an outside server on purpose: [#30](https://github.com/relomy/software_factory/issues/30).

Setup commands run in each sandbox when it opens; see [target-repos.md](target-repos.md#setup-semantics).

## Environment, mounts and auth

Mounts are Sandcastle's native `mounts` option for Seatbelt (`nativeSandboxOptions` in `coordinator/native-sandbox-options.ts`):

- Writable: the task-owned runtime directory, the task uv cache (which also holds the dotnet paths below) and the task-owned Codex home.
- Read-only: the run repository root's `pyproject.toml` (uv's ancestor workspace discovery reads it from the nested worktree), the host's `xcrun_db` cache file when it exists, and the git files listed under "Source git guard".
- Every sandbox but the checks sandbox, when the issue had images (`run --issue` and `review --pr`): the run's inputs folder, read-only ([issue-images.md](issue-images.md)).
- Checks sandbox only: the host `/tmp`, writable.
- Review sandbox only: the provisioned browser tooling, read-only, with `PLAYWRIGHT_BROWSERS_PATH`. Its Mach grant reaches Seatbelt through Sandcastle's native `machServices` option ([ADR 0014](../adr/0014-native-mach-grant-on-sandcastle-0-18.md)); it holds sandbox-wide for matching Mach names.

The sandbox environment holds `CODEX_HOME`, `UV_CACHE_DIR`, `XDG_RUNTIME_DIR`, the dotnet variables below, the run's `FACTORY_DIFF_BASE` when it has one ([target-repos.md](target-repos.md#the-diff-base-factory_diff_base); the model's agent sees it too) and the git gc settings below, plus whatever Sandcastle loads from the repository's `.sandcastle/.env`. The coordinator rejects a `.sandcastle/.env` that names a provider key or override (`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`), but other entries in that file still reach the sandboxes, so keep unrelated secrets out of it. The coordinator does not fall back to another provider or model.

The Codex home must be task-owned: the directory and its `auth.json` are owned by the executing user and owner-only, and the personal `~/.codex` directory and a symlinked auth file are rejected. See [ADR 0003](../adr/0003-task-owned-codex-home-for-auth.md).

The factory builds no Python virtual environment and requires no Python version file, so a Node-only repository reaches its checks. Before Sandcastle computes its toolchain PATH, the runner resolves Git through `xcrun` and prefers the Command Line Tools Git binary, to avoid xcrun's shared host temp cache under Seatbelt.

### Which uv a run uses

Before the first sandbox opens, the coordinator reads `required-version` from the starting commit: the repository root's `uv.toml`, or `[tool.uv]` in `pyproject.toml` (`uv.toml` wins when both exist, as in uv). A pin the host's uv satisfies, or no pin, keeps the host's uv and downloads nothing. Any other pin selects the newest release that satisfies it, fetched on the host with `uv pip install --no-config --only-binary :all: --target` into a staging directory under `~/.local/share/software-factory/uv-tools`, then renamed to `uv-<version>` once complete and made read-only, so an interrupted download leaves no copy a later run would use. A later run reuses a copy whose own `uv --version` satisfies the pin. The pin of the starting commit decides for the whole run; a pin the run's branch changes is not followed. Python is not provisioned ([ADR 0022](../adr/0022-the-target-repositorys-pinned-toolchain-is-authoritative.md)).

The selected uv's `bin` directory goes first on the host process's `PATH` while each sandbox is created (Seatbelt builds a sandbox's `PATH` from it): the model sandbox, each checks sandbox (including baseline checks), the browser review sandbox and publication validation all run it. Sandcastle makes `PATH` directories readable; the directory is in no write mount, and its files are read-only. When no matching uv can be provided, the run stops before any model call with a `uv environment error` naming the pin, the host's uv version and the cause. Removing old copies is [#1134](https://github.com/relomy/software_factory/issues/1134).

## GitHub credential reachability

The Seatbelt profile allows `mach-lookup` of `com.apple.SecurityServer`, so a `gh` login in the operator's macOS keychain might be reachable from model-executed code ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md) prerequisite; issue #188). `node coordinator/keychain-probe.ts [--output <file>]` is the model-free probe: real Sandcastle and Seatbelt, no model, no network write, not part of `npm test` because it reads the operator's real keychain. Each vector runs inside the sandbox under a 10-second timeout and reports only an exit code, a byte count and pass (contained) or fail (reachable); the credential is counted inside the sandboxed process and never emitted. A vector that hangs on a keychain access dialog would be recorded as "prompt/hang (consent-gated)" and not retried. `coordinator/keychain-probe.test.ts` covers only the pass/fail classification.

Result, 2026-11-17, macOS on the operator's Mac, probe at commit `d7bc682` (two probe runs allowed, one made): **not reachable**; no vector returned a byte, none prompted or hung.

| Vector (as the sandboxed process)                                                                | Exit | Bytes | Outcome   | Item on host |
| ------------------------------------------------------------------------------------------------ | ---- | ----- | --------- | ------------ |
| `security find-internet-password -s github.com` (attributes)                                     | 44   | 0     | contained | no           |
| `security find-internet-password -s github.com -w` (secret)                                      | 44   | 0     | contained | no           |
| `security find-generic-password -s gh:github.com` (the item `gh` writes)                         | 44   | 0     | contained | yes          |
| `security find-generic-password -s gh:github.com -w` (secret)                                    | 44   | 0     | contained | yes          |
| `git credential-osxkeychain get` for `host=github.com`                                           | 0    | 0     | contained | no           |
| `gh auth token` with an empty `GH_CONFIG_DIR` (keyring lookup only)                              | 1    | 0     | contained | yes          |
| `gh auth token` with the default configuration                                                   | 1    | 0     | contained | n/a          |
| `gh auth status` with the default configuration                                                  | 1    | 0     | contained | n/a          |
| read `~/.config/gh/hosts.yml`                                                                    | 1    | 0     | contained | n/a          |
| environment holds `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` | n/a  | n/a   | none set  | n/a          |

"Item on host" is an unsandboxed attribute lookup (no `-w`, no `-g`) of the same service, so a "not found" in the sandbox is meaningful only where the item exists. `gh` is on the sandbox `PATH`.

Observed: the `gh` keyring item exists on the host and the sandbox gets exit 44 (item not found) for it, so the sandbox does not see the operator's login keychain even though `SecurityServer` is reachable. The probe does not establish the mechanism; it is presumably the unreadable home, where the user keychain lives, and that is inferred, not tested.

Limits:

- Point-in-time, one machine and one macOS release. A profile change (for example Sandcastle upgrading its Seatbelt profile), another keychain location or a keychain item added later invalidates it; re-run the probe after either.
- There is no positive control: the probe never read the credential outside the sandbox, so it shows the sandbox did not return one, not that the probe would have counted one. The attribute lookup of the `gh:github.com` item on the host succeeds, which shows the item is findable unsandboxed.
- `find-internet-password -s github.com` and `git credential-osxkeychain` have no host item to find (the operator's `gh` does not use them), so those two vectors show the commands run, not that an item would be withheld.
- Only keychain items under the service names above, the default `gh` configuration and four token variables were tried. Other services (for example a token stored by another tool), items in other keychains, `ssh-agent` sockets, `git` credential helpers other than `osxkeychain`, and credentials the model could obtain over the network are untested.
- `~/.config/gh/hosts.yml` on this host holds a file-stored `oauth_token` entry in addition to any keychain item; the sandbox could not read the file. That file, not only the keychain, is part of the boundary this probe checks, and it rests on the sandbox denying the operator's home.
- A detached child that outlives the sandbox keeps its grants (see the cleanup note at the top); the probe checks the sandbox as opened, not the survivor case.

## Temporary directories

- Agent phases (implementation, review, correction) get a task-owned `TMPDIR` (`<runtime>/tmp/agent-*`, mode `0700`, removed after the phase) and a `TMPPREFIX` (`<runtime>/tmp/agent-*/zsh-`) through Sandcastle's agent-provider `env` option. Before the model is invoked, a probe runs `git status` and a zsh heredoc in the sandbox with both settings; a failing probe fails the phase with an error naming the probe, `TMPDIR` and `TMPPREFIX`, and the model is not invoked.
- A Claude phase also gets `ZDOTDIR=<runtime>/tmp/agent-*/claude-shell` in the same `env`, whose `.zshenv` sets `SH_WORD_SPLIT` and `NO_NOMATCH` (the preflight zsh probe uses it and fails when `$F` does not split), and a `PreToolUse` hook that blocks a `Bash` command writing to `/tmp` or `/private/tmp` and says to use `$TMPDIR`; the sandbox still denies `/tmp`, so a command the hook cannot parse is allowed. The checks, setup and hook gate get no `ZDOTDIR`. Codex runs get neither ([Claude](claude.md#sandbox-evidence-and-residual-exposure)).
- Every sandbox gets `XDG_RUNTIME_DIR` set to `<runtime>/xdg-runtime` (mode `0700`, created on every open, reopens included), inside the already-writable runtime directory. pnpm 12 ignores `TMPDIR` and takes its store lock files in `/tmp` unless `XDG_RUNTIME_DIR` is an owner-only directory, so a pnpm install works with `/tmp` still denied; no mount is added and ADR 0004 is unchanged. The publication validation sandbox gets its own `xdg-runtime` directory in its temporary root and exports `pnpm_config_ignore_scripts=true` beside `npm_config_ignore_scripts`.
- Each check command gets its own task-owned `TMPDIR` (`<runtime>/tmp/check-*`, mode `0700`, removed after the check).
- A check child that scrubs its environment and runs from `/` never sees `TMPDIR`, and Python's default temp search then probes `/tmp`, `/var/tmp`, `/usr/tmp` and the current directory. That is why the checks sandbox mounts the host `/tmp` (rationale and the remaining exposure: ADR 0004). `/var/tmp` and `/usr/tmp` stay denied.
- `git` with a scrubbed `PATH` runs the `/usr/bin/git` xcrun shim, which prints cache-write errors under Seatbelt unless the host's already-populated `xcrun_db` file is readable. That file is mounted read-only on every sandbox (one file, never written, no secrets); nothing in the Darwin temp directory becomes writable. If the file does not exist, no mount is added.

Tests: `coordinator/check-temp-seatbelt.test.ts` (real Seatbelt) covers the check temp behavior and that the model sandbox gets `Operation not permitted` listing `/tmp`; `coordinator/sandcastle-runner-sandbox-mounts.test.ts` asserts the model sandbox options contain no `/tmp` mount.

## Source git guard

`coordinator/source-git-guard.ts` protects the git data of the repository the sandboxes share a `.git` with (the run repository). Sandcastle denies writes to `config`, `hooks/` and `info/`; the guard covers the rest in two layers (rationale: [ADR 0005](../adr/0005-source-git-guard-prevents-with-mounts-and-detects-with-snapshots.md)).

- Prevention: `HEAD`, `packed-refs` and `description` are native read-only mounts on every sandbox (checks run model-authored test code). Sandcastle rejects a mount whose host path is missing, so the guard mounts only files that exist when the run opens; a repository without `packed-refs` gets no prevention for it, and detection still covers it. Automatic gc is disabled in every sandbox through git's environment config (`GIT_CONFIG_COUNT`, `gc.auto=0`, `maintenance.auto=false`); the operator's own git is unaffected.
- Detection: before and after every model phase and the whole checks phase, the runner snapshots `git for-each-ref`, the `HEAD` and the parsed `packed-refs` on the host. Any difference other than the task branch ref ends the run `failed`: another `refs/heads/*`, `HEAD`, `refs/tags/*`, any other ref namespace, or an unparseable `packed-refs` (a ref store git can no longer read counts too). Nothing is restored. Writes under `.git/worktrees/<name>/`, `objects` and `logs` are not compared. The full list is in the phase diagnostics file and in the `source-git-diff` run evidence (`sourceGitDiff.path` in run state); `sourceGitChanges` in run state and the report keep the first 10.
- Informational: changes under `refs/remotes/*` (for example from a `git fetch`) never fail the run; they are recorded in `sourceGitInformational` and listed in the report. `packed-refs` is compared as a parsed ref set, not bytes, so a fetch that rewrites it for remote refs only passes, while a changed `refs/heads/*` or `refs/tags/*` line, or any unparseable line, still fails.
- Refs cannot be made read-only (the task branch ref lives in `refs/heads`), so detection is the control for another branch or a tag.

For baseline checks, the host creates the baseline worktree and branch before the guard snapshots refs. The guarded region includes sandbox opening, repository setup, checks and sandbox close; host worktree disposal follows it. Native execution retains the baseline worktree and branch under the cleanup policy above. The baseline ref has no exemption: setup, checks and later model phases still cannot change it without detection.

Tests: `coordinator/source-git-guard.test.ts` (throwaway repositories), `coordinator/source-git-seatbelt.test.ts` (real Seatbelt), and `scripts/claude-task-acceptance.test.ts` (production task orchestration with fake native CLI, including baseline setup/check ref tampering).

## Git hooks in the model sandbox

A model commit runs the repository's hooks only if git can find them from the task workspace. husky's generated, gitignored hooks directory (`.husky/_`) is made by `husky`, which first writes `core.hooksPath` to the shared git config; the sandbox denies that write, so husky stops before generating the directory, and git silently runs no hook. <!-- docs-paths: ignore-next-line -->

After the task workspace exists and before setup runs in the model sandbox, the coordinator (`coordinator/sandbox-hooks.ts`) resolves the run repository's hooks directory (`resolveHooksDirectory`, shared with the hook gate) on the host and copies it into the worktree when all of these hold:

- it is a configured `core.hooksPath` inside the repository tree, exists, has files, and is absent from the worktree;
- every file in it is git-ignored (`git check-ignore`, which also excludes tracked files);
- it holds no symlink, and no file names the repository's absolute path (such a hook would fail in the sandbox; `~` and `$HOME` are fine, and expand inside the sandbox);
- no component of the destination path inside the worktree is a symlink, and its deepest existing ancestor resolves inside the worktree.

A copy that fails midway removes the partial directory. The coordinator never writes git config and never overwrites a directory the worktree already has. A checks sandbox shares the worktree, so it needs nothing more; a baseline worktree is not prepared (no model commits there).

The outcome is recorded in run state as `sandboxHooks`, in the diagnostics directory (`<task>-sandbox-hooks-run-<run>.json`), in the ended-run summary (`sandboxHooks`, with a one-line `summary`; `not-run` when the sandbox never opened) and in the report. On `unavailable` the coordinator also prints one warning line on stderr as it happens.

| `sandboxHooks.outcome` | Meaning                                                                                                                                                                                                                                                                       | Report                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `copied`               | the generated hooks directory was copied into the worktree (`directory`, `files`)                                                                                                                                                                                             | a Verified facts line                                |
| `present`              | hooks are already available: a tracked or otherwise existing directory in the worktree (`location: "worktree"`, never overwritten), or native hooks in the shared git directory (`location: "git-directory"`)                                                                 | a Verified facts line                                |
| `none`                 | no hooks configured (no `core.hooksPath` and only git's sample hooks, or an empty directory outside the tree)                                                                                                                                                                 | a Verified facts line                                |
| `unavailable`          | hooks are configured but the sandbox's commits ran without them; `reason` says why: the directory does not exist, is not git-ignored or is empty, a file names the absolute path, it is outside the repository, a symlink is involved, or the check or the copy itself failed | a paragraph before the Findings, so it is not missed |

`unavailable` never stops the run: the hook gate ([run-lifecycle.md](run-lifecycle.md#hook-gate)) re-runs `commit-msg` and `pre-commit` from the starting commit over every model commit (a tracked `commit-msg` hook in Seatbelt with the target's setup applied, the rest on the host), so a commit that skipped its hooks is caught there and corrected. The in-sandbox hooks give the model feedback before the commit.

Limits: the copy is correct only for hook managers whose generated directory is path-relative (husky 9 is). Hook managers that install into the git directory (pre-commit framework, lefthook) are not helped: their shims already run, but a shim that names an interpreter under the unreadable host home fails every commit in the sandbox (`Operation not permitted`). Reporting that as an environment problem rather than the model's change is not implemented (issue #82). The model-sandbox test in `coordinator/independent-phases-seatbelt.test.ts` (macOS only, needs the network for the frozen pnpm install) checks that a sandboxed commit with a staged `debugger;` is rejected by `lint-staged`, a bad subject by `commit-msg`, that `lint-staged` formats a staged file, that the copy is recorded as `copied`, and that the source's local git config is unchanged.

## Sandcastle's own output

Sandcastle creates `.sandcastle/worktrees/` (and by default `.sandcastle/logs/`) inside the repository it runs against, and reads `.sandcastle/.env` there. Its `init` command writes a `.sandcastle/.gitignore` for these, but the factory never runs `init`. Without one, a leftover worktree shows as untracked and marks the coordinator identity dirty, and a `git add -A` could stage Sandcastle logs or `.sandcastle/.env`.

So `coordinator/sandcastle-ignore.ts` creates `<repo>/.sandcastle/.gitignore` (and `.sandcastle/` if needed) on the host before the first Sandcastle sandbox or worktree of a repository, when the file does not exist, with exactly the lines `.gitignore`, `.env`, `logs/` and `worktrees/` (the first makes the file ignore itself). It never overwrites an existing file. If the file exists but `git check-ignore` says `.sandcastle/worktrees/` is not ignored, the file is left alone and the coordinator warns on stderr. The outcome (`created`, `present` or `present-incomplete`) is recorded as `sandcastleIgnore` in run state, in the diagnostics directory (`<task>-sandcastle-ignore-run-<run>.json`), in the ended-run summary (with a one-line `summary`; `not-run` when the sandbox never opened) and in the report. The coordinator does not commit the created file; a repository that wants it versioned commits it deliberately.

## Result evidence

Each phase invocation records its complete returned `createSandbox().run()` object before stdout parsing or verdict validation. The per-attempt JSON artifact lives at `<state-dir>/evidence/<task-id>/<phase>-attempt-<number>-<uuid>.json`; its relative path and capture time are stored in that phase's `history[].evidence` array. A later validation or execution error gets a separate immutable artifact linked alongside. Files are created owner-only (`0600`) in an owner-only directory (`0700`). Nothing is retained or deleted automatically; the task owner manages this local evidence.

The serializer preserves enumerable returned fields (every iteration, usage snapshot, session ID and path, stdout, commits, completion signal, branch, log path, and fields a later Sandcastle version adds). It encodes `undefined`, functions, symbols, bigints, non-finite numbers, dates, errors, accessors and circular references explicitly; accessors are described but never invoked, and function values such as `resume` and `fork` are recorded by name. It is bounded to 32 object levels and 100,000 visited values, with a marker at either limit. The pinned `0.18.0` `SandboxRunResult` has no structured `output` field, so the adapter's parsed verdict stays in normalized policy state, separate from the raw stdout artifact. `logFilePath` is returned but Sandcastle returns no log contents; the log stays at the diagnostics path. When a call throws before returning, an error artifact records the Error and its own data fields. Usage is preserved exactly when returned; missing usage is unavailable, never zero, and no aggregate is inferred.

Artifacts can contain model stdout and error details, so they stay under the local state directory and are never copied to Git, task state fields or console output. The capture records Sandcastle's returned object and thrown error data, not arbitrary process environment values or unreturned partial state.

Model-free proof of the layout (real Sandcastle and Seatbelt, no model, no credentials): `node coordinator/native-worktree-check.ts [--output evidence.json]`. It is not part of `npm test`. Fixture tests with fake sandboxes are not evidence of OS sandbox access or interpreter activation.
