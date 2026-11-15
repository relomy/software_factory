# Sandcastle is the execution layer; the factory owns policy

Status: accepted 2026-11-09 (commit 40c32ba integrated Sandcastle `0.14.0` as the phase runner); revisit if upstream gains a durable task workflow.

## Context

`@ai-hero/sandcastle@0.14.0` (pinned in `coordinator/package.json`) is a library for running prompts in isolated sandboxes. It supplies `run()`, reusable `createSandbox()`, named branches and worktrees, structured output, iteration limits, abort signals, hooks and commit SHAs. It imposes no workflow, task management or context source.

Its scaffolded templates demonstrate patterns but implement none of the factory's policy: no readiness gate, no deterministic checks gate, no blocking-finding classification, no correction cap, no human-question handoff, no single-active-task lease. `parallel-planner-with-review` merges branches automatically, which conflicts with the human merge boundary. An abort signal is process cancellation, not durable recovery.

## Decision

- Sandcastle executes each bounded agent invocation and owns sandbox and worktree machinery. The factory does not reimplement it.
- The factory owns policy in the coordinator above it: phases (readiness, implementation, checks, review, correction), the correction cap, the single-active-task lease, verdicts bound to a reviewed head, `needs-human` handoff, and the human merge and deploy boundary. See `GLOSSARY.md` and `coordinator/engine.mjs`.
- Prompts and task context are built by the factory, because Sandcastle does not own sources of task context.
- Task intake, trigger and reconciliation stay separate adapters around the coordinator, so a direct local run is useful without them.

## Consequences

- A new Sandcastle release is a dependency change reviewed against these seams, not a workflow change. `CODING_STANDARDS.md` flags custom machinery where a native Sandcastle mechanism exists.
- Factory-owned policy needs its own durable state and lease; Sandcastle supplies none.
