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

The adapter sends OTLP JSON over HTTPS to `/api/public/otel/v1/traces`, using project-key Basic Auth and `x-langfuse-ingestion-version: 4`. It does not follow redirects, retry, instrument SDKs or capture responses. There is one shutdown request, at most 128 spans and 256 KiB, with overflow dropped. Detail spans (setup, check, turn, action) can exceed that bound in a busy run, so slots are reserved: the root and up to 32 attempts are never dropped for detail, and detail spans fill the rest in arrival order. When anything is dropped, the delivered root and attempt spans carry `spans_dropped` (a count); the trace is then partial and absent detail proves nothing. Its deadline is 1.8 seconds; the engine contains the entire observer flush within 1.95 seconds after publication, report, cleanup, activity finalization and lease disposition settle. Adapter timers and sockets are unreferenced; the engine's bounded deadline remains referenced so the caller can finalize its result and exit status. Crashes have no flush guarantee; losses, duplicates and reordering are possible. No disk queue, replay or historical export exists.

For Codex engine runs, a phase attempt can contain these additional spans:

| Span             | Evidence                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `factory.setup`  | Host-measured setup command interval and outcome, with a sequence number and model, head or baseline scope.                                                          |
| `factory.check`  | Host-measured check command interval and outcome, with the check's ordinal and head or baseline scope. A baseline uses the check attempt that triggered attribution. |
| `factory.turn`   | Host-measured Sandcastle invocation interval. A continuation has its own turn ordinal.                                                                               |
| `factory.action` | A sequenced Codex exec action under its turn. The reviewed action label, outcome and exit code depend on structured evidence.                                        |

Actions are read from the native rollout within the measured turn. The reader keeps the last 4 MiB of the file, skips lines that are not JSON, and reports at most 32 exec calls per turn. It matches a tool result by call ID and requires an unambiguous structured command completion consistent with the call to report an exit code. Only reviewed exact command forms have recognizable labels, including the smoke fixture check, Git status and diff, and npm test and lint. Other action names and unverifiable outcomes are marked `unknown`. `call-to-result` measures the interval between the recorded call and result. Unknown timing uses a point at the call timestamp. Repeated actions each receive a sequence number. Each `factory.turn` carries `action_coverage`: `available` means every exec call the reader saw in the turn is reported; `partial` means some were not (the 32-call cap, a non-exec tool call, a skipped line, or a rollout longer than the 4 MiB window that reaches back into the turn); `unknown` means no single readable rollout was found. Even `available` does not prove that no action happened. Claude retains run and attempt observations.

`factory.attempt` children may precede a `factory.run` root; a later root uses the same deterministic IDs. IDs are derived from persisted diagnostics IDs, with no source IDs exported. Missing identity or invalid timing drops the span. Hashing is pseudonymization, not secrecy. Prompts, command arguments, outputs, errors, paths, repositories, models, sessions, token usage and costs stay local. A span carries error status (code 2) exactly when its outcome is the run outcome's `failed` fact: `failed` or `checks-failed`. `needs-human`, `human-review` and every other outcome carry none ([glossary](../../GLOSSARY.md), "Run outcome"). Error status has no message.

## Read a trace by Run ID

Use the opted-in run's **Run ID** from its summary or saved status. For a recovered run, use the original Run ID in the saved diagnostics IDs. The exporter and the following command use the same trace ID derivation. Run it from a checkout that includes this change: the `traceIdForRun` export in `coordinator/observation.mjs` exists only once this change is merged, so an older checkout fails to import it.

```sh
node --input-type=module -e 'import { traceIdForRun } from "./coordinator/observation.mjs"; console.log(traceIdForRun(process.argv[1]))' "$RUN_ID"
```

In a trusted host shell, set `TRACE_ID` to that value. Choose UTC bounds with padding: the root span can start well before the factory job's visible start (observed: about 70 seconds before), so a window tied to the visible start can return zero observations. Set `FROM_UTC` to 10 minutes before the run's recorded start and `TO_UTC` to 10 minutes after its recorded end (or the current time if the run is still active).

The following pinned CLI command (`langfuse-cli@1.4.0`) uses the read-only Observations v2 list operation and requests just the fields needed to explain timing and outcomes. Install or run the CLI outside the checkout if repository npm settings prevent package downloads. The CLI reads these variables by name: `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` (falls back to `LANGFUSE_HOST`), and optionally `LANGFUSE_API_VERSION`. Their values come from the private env file named by `FACTORY_LANGFUSE_ENV_FILE`. Pass that file with the CLI's `--env` flag, as shown, so the values are loaded without being printed. Do not `cat` or `echo` the file, and do not enable shell tracing (`set -x`) while it is loaded.

```sh
npx --yes langfuse-cli@1.4.0 api observations list --trace-id "$TRACE_ID" \
  --from-start-time "$FROM_UTC" --to-start-time "$TO_UTC" \
  --limit 128 --fields core,basic,metadata --json \
  --env "$FACTORY_LANGFUSE_ENV_FILE" | jq 'if .status == 200 then .body else error("langfuse-cli status \(.status)") end'
```

With `--json`, the CLI prints a `{status, headers, body}` wrapper rather than the bare Observations v2 response. The filter above checks `.status` and extracts `.body` in one pass: it prints the body only for status 200 and otherwise exits nonzero (jq exit 5) without printing data. Use `set -o pipefail` so a CLI failure is not masked by the pipeline.

Group by parent observation ID and order action children by their sequence. Subtract start time from end time for the observed interval. A response with a cursor is partial. Compare check ordinals with the saved check configuration and diagnostics, setup with the local setup diagnostics, and actions with the native rollout described below.

## From a Run ID to the native Codex rollout

1. In the run's state directory, open `<task id>.json`. Its `diagnosticsRunIds` contains the Run ID, and its `history` entries (one per phase attempt) list `evidence` paths relative to the state directory, under `evidence/<task id>/`.
2. Open the model-phase evidence files for the attempt whose turns you are comparing (`implementation-attempt-NNN-*.json`, with one file per turn when a continuation ran). Each records `promptEvidence`. When its `form` is `native-session`, `promptEvidence.sessionPath` is the host path of that turn's rollout (`rollout-<timestamp>-<session id>.jsonl` under the task's `--codex-home` `sessions/` directory) and `sessionId` is the provider session. Any other `form` means no rollout was attributable, and actions cannot be compared.
3. Select the records between the `factory.turn` span's start and end. Each `exec` `custom_tool_call` is one action. Its `custom_tool_call_output` with the same `call_id` ends it, and a `CommandExecution` `item_completed` between them carries the command and exit code. Compare sequence, outcome, exit code and interval with the `factory.action` spans. The rollout contains prompts and raw command text; read it locally and keep it out of shared logs.

## Factory requests

The operator provisions one private file outside every checkout, `~/.software-factory-langfuse/env`, mode 0600 in a 0700 directory. It holds `KEY=value` lines for `LANGFUSE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_BASE_URL`. The repository variable `FACTORY_LANGFUSE_ENV_FILE` holds its absolute path (a path, not a secret). The [factory_ops receiver](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md) reads that variable and passes it to its coordinator step only, and `scripts/with-langfuse-env.mjs` wraps the coordinator command:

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

## Live smoke for Codex detail spans

`npm run smoke:langfuse` is a separate operator check. It is not part of `npm test`, needs the network and the four host variables above, and refuses with exit code 2 (naming only the missing variable names) when they are absent. It sends one synthetic Codex-shaped run: a root, an implementation attempt, model setup, a turn, a recognized `acceptance-check` action and a head check. Then it finds the trace again by Run ID through the Observations v2 API, polling for up to a minute because ingestion is asynchronous. It prints the Run ID, the derived trace ID, the number of observations read and a PASS or FAIL line per structural check (`scripts/langfuse-smoke-verify.ts`, unit-tested offline). It never prints keys, headers or responses. Exit code 0 means every check passed. A real factory run for the #348 acceptance gate is read the same way with the documented lookup above and compared with local run evidence.

Protocol reference: [Langfuse v4 OTLP migration](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4).
