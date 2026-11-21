# Optional Langfuse observations

Engine runs can send a partial diagnostic view to Langfuse Cloud Hobby (or a compatible v4 deployment). This is disabled by default. Explore is excluded. Saved state and reports remain authoritative; absent spans prove nothing about termination or success.

Set these variables in the host environment explicitly:

| Variable              | Value                                                                               |
| --------------------- | ----------------------------------------------------------------------------------- |
| `LANGFUSE_ENABLED`    | `1`                                                                                 |
| `LANGFUSE_BASE_URL`   | Region origin, e.g. `https://cloud.langfuse.com` or `https://us.cloud.langfuse.com` |
| `LANGFUSE_PUBLIC_KEY` | Dedicated project's public key                                                      |
| `LANGFUSE_SECRET_KEY` | Dedicated project's secret key                                                      |

The observer itself loads no environment file. Factory requests (GitHub Actions) supply the variables from a private file instead; see [Factory requests](#factory-requests). Otherwise use private host credential provisioning; never put these keys in a task, repository configuration, command argument, saved state or report. `LANGFUSE_*` variables are removed from host git children (including publication), `gh` children and direct hook-gate children; model and checks sandboxes receive an explicit environment without them. This does not promise filtering for every trusted host child. Provider authentication and sandbox permissions are unchanged.

Create one observer per engine invocation. Collect all observations before its single shutdown flush: `flush()` is one-shot and idempotent, including when the first call has no observations. Concurrent or later calls share that first delivery; observations added afterward are not delivered. Do not reuse the observer for another invocation. There is no background delivery.

The adapter sends OTLP JSON over HTTPS to `/api/public/otel/v1/traces`, using project-key Basic Auth and `x-langfuse-ingestion-version: 4`. It does not follow redirects, retry, instrument SDKs or capture responses. There is one shutdown request, at most 128 spans and 256 KiB, with overflow dropped. Its deadline is 1.8 seconds; the engine contains the entire observer flush within 1.95 seconds after publication, report, cleanup, activity finalization and lease disposition settle. Adapter timers and sockets are unreferenced; the engine's bounded deadline remains referenced so the caller can finalize its result and exit status. Crashes have no flush guarantee; losses, duplicates and reordering are possible. No disk queue, replay or historical export exists.

Only completed lifecycle intervals are observed. `factory.attempt` children may precede a `factory.run` root; a later root uses the same deterministic IDs. IDs are derived from persisted diagnostics IDs, with no source IDs exported. Missing identity or invalid timing drops the span. Hashing is pseudonymization, not secrecy. Metadata is restricted to schema/kind, opaque correlation IDs, invocation kind, phase/attempt, outcome, result repair and correction. No prompts, outputs, errors, paths, repositories, models, sessions, token usage or costs are exported. Error status has no message.

## Factory requests

The operator provisions one private file outside every checkout, `~/.software-factory-langfuse/env`, mode 0600 in a 0700 directory. It holds `KEY=value` lines for `LANGFUSE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_BASE_URL`. The repository variable `FACTORY_LANGFUSE_ENV_FILE` holds its absolute path (a path, not a secret). The [Factory dispatch workflow](../ci.md#factory-requests) passes that variable to its "Run the coordinator" step only, and `scripts/with-langfuse-env.mjs` wraps the coordinator command:

- The file is parsed as data and never executed or sourced. Only the three keys are read; other lines are ignored. A line may start with `export `. One pair of matching quotes around a value is removed; a `#` after a value is part of the value, and only a line starting with `#` is a comment. An empty value counts as missing. The wrapper sets `LANGFUSE_ENABLED=1` for the coordinator and nothing else.
- Values are never printed. The wrapper does not trace the shell.
- A missing, unreadable (including mode 000) or incomplete file warns by path or key name only. The request then runs without telemetry, and the wrapper removes every inherited `LANGFUSE_*` variable from the command, so ambient keys never leak into a run that was meant to have none. Telemetry never fails a request.
- A file readable by its group or others warns on stderr with the path and octal mode only, and its keys are still loaded. A file owned by another user is refused: the wrapper warns by path and runs without telemetry.
- With the variable unset the command runs unchanged.
- Other workflow steps, including label consumption, never see the keys. The coordinator removes `LANGFUSE_*` from git (including publication), `gh`, hook-gate and sandbox children, as described above.
- Sandcastle's internal host git is vendored and inherits `process.env` unchanged, so the coordinator cannot strip `LANGFUSE_*` there. That is the "does not promise filtering for every trusted host child" caveat above, which this section does not lift.

## Synthetic manual verification

Automated tests use no network or real model. Live verification is a separate operator step; the dated wiki acceptance records distinguish completed API checks from remaining UI verification.

1. Choose a dedicated Cloud Hobby project and the matching region origin. Review [data access and retention](https://langfuse.com/faq/all/data-access-vs-data-retention). Supply the four host variables above through private provisioning.
2. Run `node scripts/langfuse-synthetic.mjs`. It accepts no content arguments and creates fresh random synthetic diagnostics IDs, a two-second checks attempt with failed outcome, and its checks-failed root. The fixed completion message reports an attempt, not confirmed ingestion.
3. In the actual Langfuse UI, find the new `software-factory` trace. Verify `factory.run` and child `factory.attempt`, matching trace hierarchy, opaque invocation/attempt metadata, `initial`, `checks`, attempt 1, `not-observed` repair, correction `no`, roughly two-second durations, and failed/checks-failed outcomes with error status.
4. Inspect the trace and observations for unexpected input, output, resource or content fields. Record only sanitized field names, values from the closed allowlist, and pass/fail findings in the wiki attachment. Do not record project keys, project identifiers or private UI URLs.
5. Unset the host variables when finished. A missing observation is inconclusive and may have no local diagnostic. Configuration and delivery failures can report one fixed category; timeouts, queue overflow and invalid facts may be silent. Inspect region/configuration and any fixed category diagnostic without pasting secrets into logs. The 256 KiB guard also drops silently, but the current closed schema and 128-span cap keep accepted facts below that bound.

Protocol reference: [Langfuse v4 OTLP migration](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4).
