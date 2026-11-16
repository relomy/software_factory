# Native provider acceptance (#167)

Provider support is not accepted as complete. The integrated code includes #163,
#164 and #166. Successful native close permits normal release under the accepted
best-effort cleanup decision; a failed or timed-out close retains exclusion.
Sandcastle 0.14.0 cannot prove whole-tree termination or a consistent final
session snapshot. Retain work and private evidence as documented in ADR 0008.
Readiness is retired; it is not an acceptance entry point.

## Reproducible bounded runner smoke

After `npm run setup`, on macOS:

```text
node scripts/claude-acceptance.mjs invalid-auth sonnet
node scripts/claude-acceptance.mjs explore sonnet /absolute/private/directory/token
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

## Acceptance frontier

| Gate                          | Deterministic / native fixture coverage                                                                                                              | Actual provider requirement                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared selection and recovery | `model-selection`, CLI, engine and Explore tests; both providers, aliases, legacy refusals                                                           | Account/model availability remains separate                                                                                                         |
| Model phases and correction   | Engine/CLI fixture workflows cover implementation, PR-head/ordinary/final review, checks/review/hooks correction, budgets and heads                  | Actual task implementation, controlled correction, review and checks passed; the first failure was injected by the harness                          |
| Native repair/auth scope      | `claude-seatbelt.test.mjs`: real Seatbelt, fake CLI/canaries, every model phase, two turns; private temp/session and deterministic sandbox isolation | Actual Haiku Bash and induced same-session repair observed before the cleanup change; revalidate affected lifecycle claims                          |
| Safe errors                   | Shared runner fixtures cover auth/quota/model/transport and generic containment without fallback                                                     | Actual invalid bearer token rejection observed; selected-model unavailability and ordinary transport failure remain unrun                           |
| Lifecycle                     | Engine/Explore/task-sandbox tests and credential-free termination probe cover cleanup behavior                                                       | Witness-driven engine interruption passed; separate Explore deadline remains outstanding. Close does not prove whole-tree stop or deletion ordering |
| Publication                   | Local/fake adapters; independent-storage acceptance with a disposable bare remote                                                                    | No external writes required or performed                                                                                                            |

The [sanitized evidence note](provider-acceptance-evidence-2026-11-16.md) records
the run attribution and outstanding gates. Do not infer authenticated acceptance from a green
unit suite, fake CLI, actual init-only probe or an error-only provider invocation.

Minimum next steps: resolve the outstanding Explore deadline scenario and arrange
controlled unavailable-model/transport cases without alternate
billing endpoints or intentional quota exhaustion. Apply the best-effort cleanup
decision in ADR 0008 when evaluating cancellation and release.
Preserve truthful unknown resolved-model identity and quota/reset data.
