# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for tracker operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`.
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`.
- **Close**: explain the outcome in a comment, then close the issue.

Infer the tracker repo from `origin`; verify the target before creating issues. File factory tickets in this repo.

## Writer identity

This section is the single source for writer identity; other docs point here.

- Attended production factory writers (issue report, draft PR, review comment, ready transition, branch push) use `FACTORY_WRITER_TOKEN` when it is supplied, otherwise the operator's current `gh` login (and ambient git credentials for push). Attended CLI and manual Actions dispatch retain this behavior.
- Unattended requests pass `--unattended --writer-token-file <private file>` to `run`, `explore` (including `explore publish`) or `review`. Every host GitHub call, including the initial issue read, identity resolution, discussion, labels, reports, PR operations and git publication, uses that file's credential. It overrides ambient token variables. Unattended git access requires an HTTPS `github.com` origin without embedded credentials; publication also refuses other destinations.
- Unattended git refuses URL-specific HTTP extra headers before initial GitHub access and checks again in each transport repository, including legacy publication checkouts. Such headers can override the designated credential. Explicit token-file commands reject duplicate `--repo`, `--state-dir`, `--codex-home` and `--writer-token-file` options before GitHub access.
- Unattended git clears inherited `GIT_CONFIG_PARAMETERS`, disables credential helpers and HTTP redirects, and refuses inherited `GIT_CONFIG`, URL rewrites, cookie files and URL-specific redirect settings. Publication refuses multiple push destinations and passes the validated HTTPS URL directly to Git, including for legacy runs. These restrictions prevent ambient authentication and destination overrides; attended fallback retains its existing behavior.
- Unattended push and fetch explicitly disable submodule recursion, overriding repository recursion settings. Submodule destinations are not validated or authorized by the parent repository's credential checks. Attended transport keeps its existing recursion behavior.
- Unattended mode refuses a missing, unreadable, empty or invalid file before any GitHub access. The file must be regular, nonsymlinked, operator-owned and owner-only, with an operator-owned, owner-only parent. It must contain one nonblank token and live outside repositories, host temporary directories, state/evidence storage and sandbox mounts (including the Codex home). A GitHub command failure stops subsequent GitHub calls, including attempted cleanup/report writes; there is no alternate-identity retry. An unresolved writer login is fatal. Saved identity is always `explicit-credential`.
- An unattended `gh api` failure names its operation as `api request`, unless the call site passes one of a fixed allowlist of constant labels (`explore issue read`, `explore reference read`). The label is never derived from the endpoint, arguments or any runtime input; the endpoint, stderr and arguments stay discarded and the stop policy is unchanged.
- Unattended Git publication command failures retain only `git push` or `git ls-remote`, an exit code from 0 through 255 (otherwise `unknown`), and a closed category: `unavailable` (ENOENT/EACCES), `timeout` (ETIMEDOUT), `aborted` (ABORT_ERR), `process-exit` (numeric exit), or `command-failure` (otherwise). No original error, cause, command arguments, output or environment is retained. `process-exit` does not distinguish a pre-push hook failure, transport failure or credential rejection; output is deliberately not parsed to guess. This diagnostic does not change the stop policy.
- Unattended pushes additionally observe the original pre-push executable through a host supervisor: `absent` (missing or non-executable), `not-entered` (executable found, no entry observed), `entered` (entry observed without completion), `completed` (child termination observed), or `unknown` (observation unavailable or invalid). Completion carries only `hook-exit=0..255` or `unknown` and `hook-signal=none`, `terminated`, `killed`, `interrupted`, `other`, or `unknown`. A nonzero hook exit or signal identifies hook rejection/termination; hook exit 0 with failed Git locates the failure outside that hook, without distinguishing transport, authentication or remote rejection. Exit 0 does not prove tests ran (the repository hook can deliberately skip them). Missing/incomplete metadata makes no stronger claim.
- Hook observation uses a bounded anonymous pipe, closed before spawning repository hook code. Push stdout/stderr are discarded, never parsed or retained. An exclusively created private directory under the operator home contains only executable proxies, outside host temporary directories (checks can write `/tmp`) and the run/runtime/cache/Codex grants. No new mount is added. The original hook path, arguments, stdin, cwd and exit/signal behavior are preserved, including Husky dispatch. Only a command-scope hooks-path setting is added; credential selection and stop-on-failure remain unchanged. Proxy files are removed after the push. This separates ordinary hook output from telemetry; it is not an integrity guarantee against malicious same-user host code or operator configurations that grant the whole home. Setup and hooks still run host-side under [ADR 0001](../adr/0001-publication-setup-and-hook-run-host-side.md).
- `--writer-token-file` is also available for attended execution; it selects the explicit credential instead of `FACTORY_WRITER_TOKEN`. The path and token stay in host authentication wiring, outside runner options and saved execution configuration. Neither is passed or mounted into the sandbox. Workflow steps pass only the path as an argument, never the token through their environment.
- File location validation also excludes Sandcastle's system read roots (including `/opt`, `/usr` and `/Library`), the selected developer tools directory, and host PATH directories and symlinked tool installations. Owner-only permissions do not keep a same-user sandbox from reading these paths. These conservative exclusions track Sandcastle 0.14's native Seatbelt read grants and must be revisited when that dependency changes.
- The fallback is never silent: the writer identity (`explicit-credential` or `gh-fallback`, plus the `gh` login when resolvable) is recorded in the run state and in the ended-run report.
- Low-level writer factories fail closed without a credential unless the caller explicitly opts into the fallback.
- Human operator setup actions may deliberately use the operator's existing `gh` login.
- Human-only provisioning: create a fine-grained PAT scoped to the intended repository with contents, issues and pull requests write permissions, then write it privately on the host with the file/directory permissions above. Provisioning is outside repository setup; agents do not create or validate live credentials. Keep credential values and personal paths out of commits and workflow files. See issue #1.

## Pull requests as a triage surface

**PRs as a request surface: no.** PRs are not triage inputs. The one exception is operational, not triage: the `agent:review` request label on an open factory PR requests a factory review ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md)).

### Review dispositions

After triaging and addressing review findings, the orchestrator posts one PR comment covering every finding: mark each as fixed with its commit SHA, or declined with the reason. Verify the published comment; the review round is complete once it is verified. Use a normal PR comment, not a formal approval or request-changes review from the operator account.

## When a skill says “publish to the issue tracker”

Create a GitHub issue. When a skill says “fetch the relevant ticket,” read it with `gh issue view`.
