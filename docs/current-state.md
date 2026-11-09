# Current state and decisions

Updated: 2026-11-09

## Outcome and evidence

Local end-to-end execution through Sandcastle 0.14.0 native macOS Seatbelt and Codex CLI 0.167.0 succeeded with explicit `gpt-6-luna`. Direct execution returned DIAGNOSTIC-OK; Sandcastle then edited the fixture to exactly eight bytes, `smoke-ok`. ChatGPT login was recognized, API-key environment variables were absent, and reading the external sentinel returned EPERM. See [results](spike-results.md) for evidence, limitations, retained runtime paths, and cleanup instructions.

The startup fix was mounting the whole task-owned temporary CODEX_HOME writable, allowing Codex runtime state. This is not the personal Codex directory. Agent commands can read the supplied credential; credential secrecy from the agent is not claimed. Native isolation has documented Keychain, network, and process limitations; one sentinel check is not proof of complete isolation.

No Docker installation, Actions runner registration, automatic scheduling, application-code modification, or production deployment occurred. No model process remains. The final sandbox handle closed; credential directory, logs, and fixture worktree were retained. Do not describe the closed handle as a live sandbox.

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

## Next: minimal GitHub Actions integration

The user agreed to move toward Actions and asked for a proposal. The following integration was proposed, but runner/account installation and registration have not yet been performed:

1. Read-only inspection by a fresh Luna agent of existing runner setup and prerequisites.
2. Prepare a manual-dispatch task in this private repository that runs the proven fixture smoke on the Mac mini. No arbitrary prompt input or PR-triggered execution initially; use trusted default-branch code.
3. Use a repository-specific self-hosted runner, separate workspace, and preferably a dedicated execution account. Account provisioning, authentication placement, and runner registration still need concrete implementation preparation and any human-only setup.
4. Explicit named branch/worktree, one active execution, overall wall-clock deadline, and no API fallback. Preserve full local logs; publish a concise Actions result without secrets.
5. Acceptance: manual Run in GitHub produces a verified Luna fixture edit on the Mac mini with no local intervention.
6. Before unattended operation, perform one cheap deterministic abort check: fixture change survives, process stops, and work remains discoverable. No model request needed. Defer comprehensive crash/restart matrices.
7. Then add explicit label-request discovery, durable request reconciliation, pause/window behavior, and eventually periodic reconciliation. Actions events wake the orchestrator; concurrency is not a durable ticket queue.

Do not let recovery testing delay initial Actions integration. Do not build a generic framework, quota predictor, custom credential broker, or observability platform for the spike.

## Repository and runtime housekeeping

The repository is private and local main tracks origin/main. Source scripts, manifests, lockfile, plans, and sanitized findings are committed. The nested disposable fixture repository under `spikes/sandcastle-smoke/workspace/` remains untracked; do not accidentally stage it as an embedded repository. Runtime credentials and full logs must remain outside Git. Local runtime paths in the results may expire; verify existence before reuse, without printing credential contents.

The [original spike plan](technical-spike-plan.md) describes broader experiments. The sequencing in this document supersedes its requirement to finish recovery testing before Actions integration. The initial four-hour timebox is historical, not evidence of actual elapsed effort or an open-ended authorization to expand scope.
