# Software Factory

A small software factory intended to reduce human coordination of coding agents.

Status: local Sandcastle/Luna smoke and two manual GitHub Actions dispatches passed, including a run using persistent task-owned Codex auth state. A dedicated non-admin `factory` account was created and verified; the runner and task-owned Codex auth state have not been migrated from the existing admin account. See [current decisions and next steps](docs/current-state.md) for evidence and limits. The private GitHub repository is https://github.com/relomy/software_factory. A separate scratch repository has not been created.

## Start here

- [Technical spike plan](docs/technical-spike-plan.md): experiments, pass criteria, stop conditions, and deployment inputs.
- [Current decisions and next steps](docs/current-state.md): start here when resuming.
- [Observed spike results](docs/spike-results.md): execution evidence and retained diagnostic locations.
- [Sandcastle orchestration assessment](docs/sandcastle-orchestration-assessment.md): pinned 0.14.0 capability mapping and the smallest recommended coordinator design.
- [Coordinator skeleton](coordinator/cli.mjs): deterministic local-only state machine and fixture entry point; it does not call a model or GitHub. See [coordinator notes](coordinator/README.md).
- [Create the standard `factory` account](scripts/create-factory-account.sh): one-time local macOS account setup; requires administrator authorization, prompts securely for a new account password, and can safely complete the exact partial account left by an interrupted prior run.
- `spikes/`: local experiment scripts.
- [CI runner operations](docs/ci-runner.md): hosted/self-hosted selection, manual overrides, and the activation gate.
- [Provision the dedicated CI runner](docs/cirunner-setup.md): terminal wizard, privileged handoff and boot-time service as `cirunner`.

## Agreed scope

Start with one application project, provisionally DK Results, and one active agent run across all tasks. Evaluate GitHub Actions coordinating execution on the Mac mini through Sandcastle with Codex subscription authentication, without automatic billing or provider fallback.

Explicit agent:explore, agent:implement, and agent:review labels request tasks; triage labels describe readiness. Exploration requires human authorization before implementation. Implementation receives independent readiness assessment and fresh-context review, with at most two automatic correction cycles. Humans retain merge and deployment control.

The full specification supplied in the planning conversation has not yet been transcribed here. This summary and the spike plan do not replace it.

## Artifact placement

Keep plans and sanitized results in `docs/`, and experiment scripts in `spikes/`. Execute experiments in a dedicated Mac mini account and workspace. Use a separate private scratch GitHub repository for experimental issues and PRs once creation is authorized.

Credentials and runtime state stay outside Git. Supplementary evidence may live in `~/.agents/wiki/software_factory/attachments/`; durable conclusions belong here.
