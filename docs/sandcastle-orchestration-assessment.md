# Sandcastle orchestration assessment

Research date: 2026-11-09

Pinned package: `@ai-hero/sandcastle@0.14.0`

Package source commit: `7fe4a919b07d31a63db195bbc7890566de609579` (peeled `v0.14.0` tag)

Upstream main inspected: `ed8e7164e0a5d65a0a98c6917508b45cd2de89a8`

## Decision

Reuse Sandcastle as the execution layer, not as the factory's complete task workflow. Version 0.14.0 supplies a useful programmatic API (`run()`, reusable `createSandbox()`, named branches/worktrees, structured output, iteration limits, abort signals, hooks, logging, and commit SHAs). Its scaffolded workflows demonstrate patterns, but none implements this factory's policy and safety gates. Add a small factory-owned task coordinator above the Sandcastle API. Keep task intake/reconciliation and run triggering as separate adapters around that coordinator.

This assessment did not call a model or run an application task. The installed package tarball was fetched for source inspection only; the existing smoke fixture, runner, and authentication state were not changed.

## Evidence from 0.14.0

The published package tarball is the exact pinned package recorded by this repo's smoke manifest. `npm view @ai-hero/sandcastle@0.14.0 gitHead` returns the peeled tag commit above. The archive contains `dist/templates/{blank,simple-loop,sequential-reviewer,parallel-planner,parallel-planner-with-review}` and public declarations for `run()`, `createSandbox()`, `maxIterations`, `signal`, structured `Output`, and commit SHAs.

- `simple-loop` is a backlog loop template, not a task policy engine.
- `sequential-reviewer` loops through open backlog items, runs an implementer and then a reviewer on the same branch. The reviewer prompt asks it to improve and commit changes itself. The template has no independent readiness gate, deterministic checks gate, blocking-finding classification, correction-cycle cap, human question handoff, or approval boundary. It does supply a useful pattern for reusing one `createSandbox()` handle across sequential phases.
- `parallel-planner-with-review` plans and runs multiple issues concurrently, then starts a merger agent that merges branches. That conflicts with the single-active-task invariant and human merge boundary. Do not reuse its overall flow.
- The public API exposes abort signals, structured output parsing/validation, per-run iteration limits, branch/worktree management, commit SHAs, and logging. These make it feasible to implement the desired state machine without replacing Sandcastle's process/sandbox machinery. An abort signal is process cancellation, not durable run recovery or queue coordination.
- `sandcastle init` and its templates are scaffolding/examples. The project README describes a library that executes prompts in isolated sandboxes and handles branches/commits; it says it imposes no opinions about workflow, task management, or context sources.

The installed archive was inspected directly, including both template `main.mts` files and the sequential review prompt. Upstream source/docs were also checked at the pinned tag and `main` snapshot listed above. The tag API and package metadata establish the exact release source; upstream `main` is cited only as a current cross-check, not as the implementation dependency.

## Requirement mapping

| Factory requirement                            | Sandcastle 0.14.0 coverage                                                                | Factory-owned responsibility                                                                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Readiness assessment before implementation     | No matching stage or gate in templates                                                    | Call a readiness task; validate its structured result and stop/return to triage when rejected.                                                        |
| Implement, then run project checks             | Agent execution and host/sandbox `exec()` are available; no policy gate                   | Invoke implementer, then deterministic repository checks; do not interpret a commit as passing checks.                                                |
| Fresh-context independent review               | A second `run()` can launch a separate agent invocation; built-in reviewer pattern exists | Start a fresh review invocation after checks, bind it to a reviewed diff/head, and classify only blocking findings for correction.                    |
| At most two correction cycles                  | `maxIterations` limits one agent invocation; it does not implement this cross-stage loop  | Persist and enforce a correction counter at the coordinator boundary; end with unresolved findings after cycle two.                                   |
| Questions end a run; answers trigger another   | No task handoff state or human interaction service                                        | Treat a validated question result as terminal `needs-human`; persist the open question and resume only on a later trigger/answer.                     |
| Bind verdict to reviewed head and requirements | Commit SHA results are available; no review identity policy                               | Persist the input/spec revision and exact Git head (and preferably diff/base identity) with each verdict; invalidate it after relevant changes.       |
| One active task across task kinds              | No durable global lock or cross-process scheduler                                         | Acquire a single-writer lock/lease in durable factory metadata before starting any task; reject/defer duplicates and recover stale leases explicitly. |
| Human retains merge/deploy boundary            | Named branches and commit information support a handoff; templates may merge              | Return a branch/PR candidate and review evidence. Do not run a merge task or deployment automatically.                                                |

## Smallest reusable architecture

1. **Factory task coordinator (local entry point).** A thin command such as `factory run <task-id>` loads a normalized task request, acquires the one-active-task lease, executes explicit task phases via Sandcastle `run()`/`createSandbox()`, persists phase outcomes and identities, and exits with a terminal status. Keep the state model small: `accepted → readiness → implementation → checks → review → correction (0..2) → human-review`, with terminal `needs-human`, `blocked`, `rejected`, or `failed` outcomes. Exploration can be a separate task definition that produces evidence/proposal and ends for human authorization.
2. **Task/prompt adapters.** Define the smallest task-specific inputs and outputs for readiness, explore, implement, review, and correction. Use Sandcastle structured output for machine decisions where appropriate, validate outputs at the coordinator boundary, and keep check execution deterministic. Use fresh independent invocations for readiness and review; do not give the reviewer an implementation role. Keep prompts/context construction in the factory, since Sandcastle does not own sources of task context.
3. **Durable request/reconciliation adapter.** Separately map GitHub Issues labels and comments to accepted requests, idempotently record acceptance before removing request labels, store the task/run state and results, and reconcile incomplete state after interruption. This layer owns repeated-poll dedupe; Actions concurrency alone is not a durable queue. The first local proof can accept a fixture task document and write run metadata locally, with no GitHub access or account migration.
4. **Trigger adapters.** Local CLI starts the same coordinator directly. A later manual GitHub Actions workflow only checks out the repository, establishes the execution environment, and calls that same CLI with an accepted task id; it does not reimplement task phases. Keep issue/PR/schedule triggers disabled until reconciliation and cancellation/recovery gates are validated.

The factory coordinator is task orchestration; GitHub intake/reconciliation is durable coordination; the trigger decides when the coordinator is called; Sandcastle executes each bounded agent invocation. These seams let a local direct run be useful before GitHub-driven task intake exists.

## Recommended next implementation slice

After this assessment, implement only a deterministic, no-model coordinator skeleton: a direct local CLI accepts one small fixture task, obtains/releases a single-active-task lease, moves through a fixed phase-state record with mocked outcomes, records a reviewed-head identity, limits correction transitions to two, and ends cleanly on a human-question state. Keep its execution interface narrow enough that a later adapter can replace mocked phase operations with Sandcastle calls. Do not make an application-code change, invoke a model, use GitHub, or move runner/account/auth state in that slice. Once the state machine is reviewable, implement Sandcastle-backed phase calls behind that same interface.

This is a bounded next slice rather than a full design specification. If implementation expands beyond the small coordinator seam into a larger feature, follow the chief-of-staff spec and ticket procedures first.

## Sources

- Pinned [`v0.14.0` README](https://github.com/mattpocock/sandcastle/blob/v0.14.0/README.md) and [run API guide](https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/run.md).
- Pinned [`sequential-reviewer` implementation](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/templates/sequential-reviewer/main.mts) and [review prompt](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/templates/sequential-reviewer/review-prompt.md).
- Pinned [`parallel-planner-with-review` implementation](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/templates/parallel-planner-with-review/main.mts).
- [v0.14.0 release notes](https://github.com/mattpocock/sandcastle/releases/tag/v0.14.0).
- Current upstream [`main` README](https://github.com/mattpocock/sandcastle/blob/main/README.md) and [changelog](https://github.com/mattpocock/sandcastle/blob/main/CHANGELOG.md), checked at `ed8e7164e0a5d65a0a98c6917508b45cd2de89a8` on 2026-11-09. These confirm the upstream project framing; behaviors attributed to the pinned package above were verified against the package archive and pinned source links.
