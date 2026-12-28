# Native provider acceptance (#167)

The integrated code includes #163,
#164 and #166. Successful native close permits normal release under the accepted
best-effort cleanup decision; a failed or timed-out close retains exclusion.
Sandcastle 0.18.0 cannot prove whole-tree termination or a consistent final
session snapshot. Retain work and private evidence as documented in ADR 0008.
Readiness is retired; it is not an acceptance entry point.

## Reproducible bounded runner smoke

After `npm run setup`, on macOS:

```text
node scripts/claude-acceptance.ts invalid-auth sonnet
node scripts/claude-acceptance.ts explore sonnet /absolute/private/directory/token
```

These are separate opt-in actual CLI scenarios, never unit tests. The invalid-auth
scenario creates a deliberately invalid test value; it does not access personal
login storage. Explore requires the dedicated subscription input documented in
[claude.md](claude.md). Run one scenario, inspect its outcome, and stop on failed
prerequisites. Do not blindly retry or switch provider/model. No external source,
remote, tracker or publication is configured.

Each command creates a small disposable local Git repository, uses the production
shared runner, native `claudeCode()` and Seatbelt, and limits execution (including
repair) to five minutes. The separate 30-second cleanup window uses the existing
`closeExecution` contract. This is an operational bound, not termination proof.
The script retains all storage under an owner-only home directory and prints its
private location. Do not remove it until all native descendants are independently
confirmed stopped; retain evidence afterward. No personal session is read or
deleted. Raw diagnostics and sessions must remain private.

Explore asks for an actual Bash invocation of a local witness program. The harness
induces a missing first result after the native return. Validation requires two captured native turns
with identical session/selection, a repair prompt, successful matching Bash tool
result, a file witness, and a valid final structured result. The validator's
unit fixtures test rejection behavior only and never count as model evidence.

The runner probe is not the Explore coordinator deadline path or the engine
workflow. Its `accepted` field reports only successful runner smoke validation and
successful close, not full lifecycle acceptance. Descendant termination remains
unproved even when close succeeds. No automatic lease removal or custom termination mechanism
is supplied by this harness.

## Gates

No record says the selected-model-unavailable or ordinary transport failure
scenario was run. `scripts/claude-failure-acceptance.ts` reports both as
unsupported.

The [sanitized evidence note](provider-acceptance-evidence-2026-11-16.md) records
the run attribution and outstanding gates. Do not infer authenticated acceptance from a green
unit suite, fake CLI, actual init-only probe or an error-only provider invocation.
