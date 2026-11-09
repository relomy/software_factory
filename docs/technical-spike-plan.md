# Software factory technical spike

Date: 2026-11-09
Status: Core of experiment 1 passed in a local fixture; see [sanitized results](spike-results.md). Experiments 2–4 remain incomplete.
Authorization: User authorized a local technical spike, pinned Sandcastle installation, and local fixture work. No credentials changes, GitHub writes, or factory implementation performed.

## Decision to answer

Can GitHub Actions coordinate runs on the Mac mini through Sandcastle while preserving Codex subscription authentication, useful isolation, and recoverable work, with less custom coordination than launchd plus Sandcastle?

DK Results remains the provisional application pilot. This spike uses a private scratch GitHub repository and a dedicated execution directory, leaving application tickets and code untouched.

## Boundaries

- Four-hour initial execution timebox, excluding credential setup. Record unresolved questions when time expires; do not expand into infrastructure development.
- Pin and record the Sandcastle version and selected isolation and branch strategies.
- One active agent run across assessment, implementation, review, and rework.
- Use Codex with intended subscription authentication. No automatic provider switch, API billing fallback, or purchase of capacity.
- No automatic merge, production deployment, or production data access.
- Use deterministic fixture processes for coordination and interruption tests; reserve agent calls for authentication and the final demonstration.
- Never record authentication material in artifacts or execution output.

## Experiments, in order

### 1. Subscription authentication and isolation

Invoke a tiny Codex task through Sandcastle to edit a fixture file. Place a harmless sentinel outside the permitted filesystem and attempt access from the same isolation environment.

Pass: unattended execution succeeds using the intended subscription authentication; its authentication mode is evidenced without exposing credentials; unrelated sentinel access is denied. Document allowed filesystem, environment, network, and credential access. Denial of one sentinel is limited evidence, not proof of complete isolation.

Stop: authentication fails, requires unapproved billing, or requires broader personal access than accepted. Do not infer billing mode merely from successful execution.

### 2. Cancellation, timeout, and recovery

Use a deterministic fixture process that creates both committed and uncommitted changes. Exercise cancellation and timeout separately. Check ordinary working files as well as Git refs. Later repeat cancellation through Actions in experiment 3.

Pass: child processes terminate; committed and uncommitted work remain identifiable and recoverable; a subsequent execution reconciles the same work without duplicate branches or PRs. Recovery does not depend on a final agent handoff. Record any intentional discard behavior and remaining restart gaps.

Stop: useful work disappears, child processes remain uncontrolled, or recovery cannot determine ownership safely.

### 3. Actions coordination

Connect the scratch repository to the chosen Mac mini execution environment. Submit multiple durable requests close together. Exercise pause, a short simulated execution window, Actions cancellation, and replacement of pending executions. Use fixture tasks rather than paid agent calls.

Pass: at most one execution is active; outstanding requests remain discoverable despite event coalescing or pending-execution replacement; pause and closed windows prevent new agent starts; active work may finish after window closure; cancellation preserves work as in experiment 2.

Treat Actions events as wake-ups. Reconcile requests from GitHub rather than treating Actions concurrency as a durable ticket queue. Do not consume a request until its acceptance has been durably recorded.

A review or rework is a new run and must respect the start window. Do not silently treat an entire chain of tasks as one already-started run.

### 4. Thin implementation and review demonstration

Attempt only after experiments 1–3 pass and time remains. Request a trivial scratch-ticket implementation, run a deterministic check, and invoke a separate fresh-context review.

Pass: exactly one traceable PR awaits human review; findings identify the reviewed head commit; no automatic merge occurs. Inject a simulated capacity failure and confirm deferral without a repeated invocation loop or billing fallback. Simulation establishes control-flow behavior, not real provider failure recognition.

## Deployment inputs to resolve before execution

- Mac mini availability, OS/architecture, execution account, and permitted local access.
- Private scratch repository, repository-scoped credentials, and safe credential delivery.
- Exact Codex and Sandcastle versions, agent provider, isolation prerequisites, and branch preservation settings.
- Subscription authentication mechanism and evidence that no API fallback is enabled.
- Actions execution registration and isolation choice; trusted trigger policy.
- Execution directory, retained artifact location, and cleanup ownership.
- Timezone, simulated window, pause control, polling/trigger mechanism, timeouts, and cancellation handling.
- Accepted limits on filesystem, Keychain, network, and private dependency access.

## Evidence and output

For each experiment record configuration, exact commands, observed outcomes, pass/fail/not-attempted, limitations, and elapsed effort. Preserve harmless fixture changes and sanitized execution output when useful. Distinguish documentation claims, simulated outcomes, and direct observations.

Produce a short decision record recommending one of:

1. Proceed with Actions plus Sandcastle.
2. Retain launchd plus Sandcastle, with the specific Actions costs documented.
3. Investigate one named blocker before choosing.

Include residual custom coordination responsibilities and cleanup instructions. A failed gate is a useful spike result; it does not authorize changing the approved factory design.

## Documentation starting points

Revalidate these against the pinned versions before execution:

- [Sandcastle](https://github.com/mattpocock/sandcastle)
- [Sandcastle sandbox providers](https://github.com/mattpocock/sandcastle/blob/main/docs/guide/sandbox-providers.md)
- [Sandcastle run reference](https://github.com/mattpocock/sandcastle/blob/main/docs/guide/run.md)
- [Sandcastle branch strategies](https://github.com/mattpocock/sandcastle/blob/main/docs/guide/branch-strategies.md)
- [GitHub Actions concurrency](https://docs.github.com/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
- [GitHub self-hosted runners](https://docs.github.com/en/actions/concepts/runners/self-hosted-runners)
- [Codex authentication](https://developers.openai.com/codex/auth)

## Related design decisions

The factory uses explicit agent:explore, agent:implement, and agent:review task requests, separate from readiness labels. Exploration requires human authorization before implementation. Accepted requests are durably recorded before their labels are removed; reapplying a label requests another run. Readiness rejection returns a ticket to triage without automatically starting exploration. Human merge and deployment control remain intact.
