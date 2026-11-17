# Optional Langfuse observations

Engine runs can send a partial diagnostic view to Langfuse Cloud Hobby (or a compatible v4 deployment). This is disabled by default. Explore is excluded. Saved state and reports remain authoritative; absent spans prove nothing about termination or success.

Set these variables in the host environment explicitly:

| Variable              | Value                                                                               |
| --------------------- | ----------------------------------------------------------------------------------- |
| `LANGFUSE_ENABLED`    | `1`                                                                                 |
| `LANGFUSE_BASE_URL`   | Region origin, e.g. `https://cloud.langfuse.com` or `https://us.cloud.langfuse.com` |
| `LANGFUSE_PUBLIC_KEY` | Dedicated project's public key                                                      |
| `LANGFUSE_SECRET_KEY` | Dedicated project's secret key                                                      |

No environment file is loaded by the observer. Use private host credential provisioning; never put these keys in a task, repository configuration, command argument, saved state or report. `LANGFUSE_*` variables are removed from host git children (including publication) and direct hook-gate children; model and checks sandboxes receive an explicit environment without them. This does not promise filtering for every trusted host child. Provider authentication and sandbox permissions are unchanged.

Create one observer per engine invocation. Collect all observations before its single shutdown flush: `flush()` is one-shot and idempotent, including when the first call has no observations. Concurrent or later calls share that first delivery; observations added afterward are not delivered. Do not reuse the observer for another invocation. There is no background delivery.

The adapter sends OTLP JSON over HTTPS to `/api/public/otel/v1/traces`, using project-key Basic Auth and `x-langfuse-ingestion-version: 4`. It does not follow redirects, retry, instrument SDKs or capture responses. There is one shutdown request, at most 128 spans and 256 KiB, with overflow dropped. Its deadline is 1.8 seconds; the engine contains the entire observer flush within 1.95 seconds after publication, report, cleanup, activity finalization and lease disposition settle. Adapter timers and sockets are unreferenced; the engine's bounded deadline remains referenced so the caller can finalize its result and exit status. Crashes have no flush guarantee; losses, duplicates and reordering are possible. No disk queue, replay or historical export exists.

Only completed lifecycle intervals are observed. `factory.attempt` children may precede a `factory.run` root; a later root uses the same deterministic IDs. IDs are derived from persisted diagnostics IDs, with no source IDs exported. Missing identity or invalid timing drops the span. Hashing is pseudonymization, not secrecy. Metadata is restricted to schema/kind, opaque correlation IDs, invocation kind, phase/attempt, outcome, result repair and correction. No prompts, outputs, errors, paths, repositories, models, sessions, token usage or costs are exported. Error status has no message.

## Synthetic manual verification

Automated tests use no network or real model. Live verification is a separate operator step; the dated wiki acceptance records distinguish completed API checks from remaining UI verification.

1. Choose a dedicated Cloud Hobby project and the matching region origin. Review [data access and retention](https://langfuse.com/faq/all/data-access-vs-data-retention). Supply the four host variables above through private provisioning.
2. Run `node scripts/langfuse-synthetic.mjs`. It accepts no content arguments and creates fresh random synthetic diagnostics IDs, a two-second checks attempt with failed outcome, and its checks-failed root. The fixed completion message reports an attempt, not confirmed ingestion.
3. In the actual Langfuse UI, find the new `software-factory` trace. Verify `factory.run` and child `factory.attempt`, matching trace hierarchy, opaque invocation/attempt metadata, `initial`, `checks`, attempt 1, `not-observed` repair, correction `no`, roughly two-second durations, and failed/checks-failed outcomes with error status.
4. Inspect the trace and observations for unexpected input, output, resource or content fields. Record only sanitized field names, values from the closed allowlist, and pass/fail findings in the wiki attachment. Do not record project keys, project identifiers or private UI URLs.
5. Unset the host variables when finished. A missing observation is inconclusive and may have no local diagnostic. Configuration and delivery failures can report one fixed category; timeouts, queue overflow and invalid facts may be silent. Inspect region/configuration and any fixed category diagnostic without pasting secrets into logs. The 256 KiB guard also drops silently, but the current closed schema and 128-span cap keep accepted facts below that bound.

Protocol reference: [Langfuse v4 OTLP migration](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4).
