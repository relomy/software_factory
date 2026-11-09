# Current state and decisions

Updated: 2026-11-09

## Outcome and evidence

Local end-to-end execution through Sandcastle 0.14.0 native macOS Seatbelt and Codex CLI 0.167.0 succeeded with explicit `gpt-6-luna`. Direct execution returned DIAGNOSTIC-OK; Sandcastle then edited the fixture to exactly eight bytes, `smoke-ok`. ChatGPT login was recognized, API-key environment variables were absent, and reading the external sentinel returned EPERM. See [results](spike-results.md) for evidence, limitations, retained runtime paths, and cleanup instructions.

On 2026-11-09, the user superseded the earlier preparation-only boundary and authorized runner installation/registration, a trusted-branch workflow commit and push, and a real manual dispatch. The [manual Actions run](https://github.com/relomy/software_factory/actions/runs/42602945335) completed successfully in 17 seconds on `main` at `ab23ecdbd57970b9d103e953aea8fe0385de7f41`. Startup checks reported ChatGPT login, no API-key environment variables, and denied the external sentinel with EPERM. The fixed script used `gpt-6-luna`; direct Codex exited 0; Sandcastle reported `fixtureEditedAsRequested: true`. An independent host check confirmed the retained `spike/actions-42602945335` worktree contains exactly eight bytes, `smoke-ok`, without a trailing newline. Diagnostics remain owner-only at `/var/folders/_l/7hsdj5516cl4pgp_pdnj84zh0000gn/T/tmp.RsZrZkoHDR/diagnostics/actions-42602945335/`.

The repository-specific `software-factory-mac-mini` runner (Actions runner 2.338.2) is registered online and installed as a per-user LaunchAgent. As of 2026-11-09 it runs as the existing `alewando` admin account; a dedicated account was not created because the host has no other human account and non-interactive sudo requires a password. The workflow is manual-only, checks out `main`, accepts no inputs, has read-only repository permissions, serializes its own runs, and has a 15-minute deadline. It uses a separate Actions work directory and a separate Sandcastle fixture worktree. A no-model deterministic abort check also passed: SIGTERM stopped a fixture child process, its uncommitted edit survived, and Git status still identified the modified file. The owner-only abort diagnostics were copied to `$HOME/.local/share/software-factory/diagnostics/actions-42602945335/abort-check-R4K6g7/`; the temporary source copy remains. This does not establish Actions cancellation or restart recovery.

The startup fix was mounting the whole task-owned temporary CODEX_HOME writable, allowing Codex runtime state. This is not the personal Codex directory. Agent commands can read the supplied credential; credential secrecy from the agent is not claimed. Native isolation has documented Keychain, network, and process limitations; one sentinel check is not proof of complete isolation.

Provider-auth source review on 2026-11-09 found that Sandcastle's built-in `codex()` and `claudeCode()` helpers launch their CLIs and accept explicit environment values; they do not discover or copy host login state. `seatbelt()` gives runs a private `HOME`, so the task-owned Codex `CODEX_HOME` directory remains an intentional harness responsibility. Codex's file-based ChatGPT login refreshes during use and needs its writable persistent directory. Claude subscription login would need an explicitly supplied credential directory or `CLAUDE_CODE_OAUTH_TOKEN`; no Claude auth mode is selected or configured. See [provider auth research](sandcastle-provider-auth.md). No implementation change was justified.

On 2026-11-09, the user asked whether the GitHub runner itself can run under Seatbelt. It can be wrapped in a custom outer Seatbelt profile, but this is not a ready-made Sandcastle integration. Sandcastle 0.14.0 calls `sandbox-exec` for each run and its preflight can fail when started inside a restrictive outer Seatbelt. A local harmless check confirmed a restrictive outer profile returns `Operation not permitted` for the nested invocation; an outer allow-default profile did permit it. Keep the existing per-run Seatbelt for now and do not treat a custom runner-wide profile as necessary or already validated. The dedicated standard account remains an optional, independent defense-in-depth boundary, not a technical prerequisite. Details and evidence are in [runner Seatbelt research](runner-seatbelt-research.md).

On 2026-11-09, the task-owned CODEX_HOME and retained diagnostics were copied from the temporary root to `$HOME/.local/share/software-factory/` (owner-only directories; `auth.json` mode 600). The Actions workflow now uses those persistent paths. The manual run [42605714119](https://github.com/relomy/software_factory/actions/runs/42605714119) passed at `a760cb9522b0c4c57b21a572fba8dd57771efca5`: ChatGPT login was recognized from the durable CODEX_HOME, API-key variables were absent, the outside sentinel returned EPERM, direct Codex exited 0, and Sandcastle edited the fixture to exactly eight bytes, `smoke-ok`. The fixture worktree is `.sandcastle/worktrees/spike-actions-42605714119/`. The Actions runner remained online and idle as runner 2.338.2. This improves persistence beyond `/var/folders`; the cache remains readable by workflow code running as the same account and is not an account or security boundary. The old temporary task-owned CODEX_HOME copy remains at its temporary root because environment review rejected its removal; the workflow no longer uses it, and the temporary diagnostics were retained both there and in the persistent diagnostics directory.

On 2026-11-09, the user reported successful recovery and verification of the dedicated `factory` account after running the corrected [account-creation script](../scripts/create-factory-account.sh): UID 502, primary group 20, home `/Users/factory`, shell `/bin/zsh`, and not in the admin group. The earlier partial record was completed; the account was not recreated or reset. This records account creation only. The Actions runner and task-owned Codex auth state remain with the existing `alewando` admin login and have not been migrated; fresh provider sign-in is not established as mandatory. Keep any later runner/account/auth migration as a separate task.

No Docker installation, automatic scheduling, application-code modification, or production deployment occurred. No API billing or fallback was used. No model process remains. The final sandbox handle closed; credential directory, logs, and fixture worktrees were retained. Do not describe the closed handle as a live sandbox.

## Factory decisions

- Primary goal: reduce human agent coordination and supervision, measured by interventions, corrections, review effort, and useful verified output.
- One application project initially, provisionally DK Results. Other candidates considered were DK Dashboard, NBA Sheet, and Capture Workflow. Suitable current pilot tickets remain unverified.
- One active agent run across tasks. GitHub Issues and GitHub hold durable requests and outputs; minimal local execution metadata supports reconciliation.
- Use existing subscription-backed Codex, explicitly Luna for spike execution. No silent model/provider fallback, API billing, capacity purchases, automatic merges, or production deployments.
- Task labels agent:explore, agent:implement, and agent:review request work; existing triage labels describe readiness. ready-for-agent alone is not an implementation request.
- Record accepted requests durably before removing request labels. Reapplying a label requests another run. Repeated polling must not duplicate work.
- Exploration produces evidence and a proposal, then requires human authorization before implementation. Readiness rejection returns a ticket to triage without automatically starting exploration. Decomposition and interactive requirements discovery stay human-initiated.
- Implementer task receives independent readiness assessment, existing project checks, and separate fresh-context automated review. Only blocking findings trigger rework; maximum two correction cycles. Optional suggestions do not prolong the loop. Human approval remains the merge boundary.
- Human questions end runs; answers trigger later runs. Preserve requirements and reviewed-head identity so old verdicts are not applied to changed inputs.
- Manual pause, execution windows, bounded deadlines, and deferral on capacity failure provide the initial consumption controls. They do not guarantee reserved interactive quota.
- Observe, supervised execution, then a small unattended pilot. Three varied scenarios cover straightforward implementation, readiness rejection, and substantive tested implementation; they do not establish long-term reliability.

The original long-form specification was supplied in the planning conversation and has not been copied verbatim into this repository. This decision record captures the current working scope and amendments; do not claim the full original specification is present.

## Working preferences

Use fresh Luna subagents for subsequent tasks; do not keep reusing the old preflight agent. Haiku is acceptable for simple mechanical work; use Sol only when necessary. Protect parent context and communicate concrete progress frequently.

Keep the diagnostic environment and useful work available during debugging. Stop failed/hung processes separately; do not tear down credentials and logs after every attempt. Retain full raw diagnostic output owner-only outside Git; redact actual secrets from chat and committed artifacts. Do not discard useful errors under the guise of sanitization.

## Orchestration assessment (2026-11-09)

The [Sandcastle orchestration assessment](sandcastle-orchestration-assessment.md) inspected the pinned 0.14.0 package templates and upstream source. Sandcastle supplies execution primitives, not the factory's complete task lifecycle. Its sequential-reviewer and parallel-planner-with-review templates do not match the readiness, bounded correction, human-question, single-active-task, and human-merge rules. Recommendation: build a small factory-owned coordinator above `run()` / `createSandbox()`, with a direct local CLI as the entry point; keep GitHub intake/reconciliation and triggers as separate adapters. Actions should call that same local entry point later.

Recommended next slice: a deterministic, no-model coordinator skeleton with a local fixture task, single-active-task lease, persisted state transitions, reviewed-head identity, two-cycle cap, and human-question terminal state. Then add Sandcastle-backed phases behind the same narrow interface. No runner/auth migration or application task is a prerequisite.

## Separate Actions-specific gates

The initial manual-dispatch acceptance criterion passed. The action is intentionally a fixture smoke only; it does not implement factory ticket discovery or durable request reconciliation. The runner remains tied to this machine, the current admin login account, its local fixture checkout, and the task-owned Codex auth directory at `$HOME/.local/share/software-factory/codex-home`. The auth directory is persistent and owner-only but readable to the workflow running as that same account; it is not a security boundary. Treat the runner as able to execute trusted `main` code with this account's access; Sandcastle Seatbelt is not a VM boundary. The old temporary cache copy remains unused until it expires or is safely removed.

Before expanding triggers, separately test actual Actions cancellation and restart recovery. Keep PR, issue-label, schedule, arbitrary prompt, automatic merge, API billing, and production triggers disabled until their own gates are explicitly authorized and validated. Actions concurrency is not a durable ticket queue.

Do not build a generic framework, quota predictor, custom credential broker, or observability platform for the spike.

## Repository and runtime housekeeping

The repository is private and local main tracks origin/main. Source scripts, manifests, lockfile, plans, and sanitized findings are committed. The nested disposable fixture repository under `spikes/sandcastle-smoke/workspace/` remains untracked; do not accidentally stage it as an embedded repository. Runtime credentials and full logs must remain outside Git. Local runtime paths in the results may expire; verify existence before reuse, without printing credential contents.

The [original spike plan](technical-spike-plan.md) describes broader experiments. The sequencing in this document supersedes its requirement to finish recovery testing before Actions integration. The initial four-hour timebox is historical, not evidence of actual elapsed effort or an open-ended authorization to expand scope.
