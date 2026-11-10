# Sandcastle / Codex local spike result

Date: 2026-11-09
Status: Core local Sandcastle/Codex smoke passed; cancellation, Actions, and review experiments remain.
Scope: local disposable fixture only; no app repo, Docker, Actions, or GitHub touched. User-authorized temporary copy of the existing ChatGPT auth file was used; source credential was not read or changed.

## Result

Sandcastle `@ai-hero/sandcastle@0.14.0` successfully constructed and ran its native macOS `seatbelt()` sandbox from this Codex execution context. A command inside it could not read a known sentinel file located beside (outside) the fixture repository. This disproves the earlier assumption that the present harness necessarily prevents nested Sandcastle Seatbelt startup; the direct provider check is the relevant evidence.

The core smoke now succeeds with a task-owned temporary `CODEX_HOME`: a single copy of `~/.codex/auth.json` is readable by the sandbox, the explicit `gpt-6-luna` diagnostic returns successfully, and the Sandcastle run edits the fixture exactly as requested. No API-key environment variables were forwarded; no host home or Keychain was mounted. Sandcastle's docs caution that Seatbelt does not guarantee Keychain isolation, so treat the user-authorized auth-file exposure as an accepted risk for this local smoke only.

## Host and setup observations

- Host facts from task context: arm64 macOS 27.2, Node v26.13.0, Codex CLI 0.167.0, `/usr/bin/sandbox-exec` present, Docker absent; current account is `alewando`, not dedicated.
- Read-only `codex login status` output: `Logged in using ChatGPT`.
- Pinned package: `@ai-hero/sandcastle@0.14.0`. `npm view` showed runtime dependency `@clack/prompts ^1.1.0`, optional provider peers (E2B, Modal, Daytona, Fly Sprites, Vercel), and package `prepare: husky` but no install/postinstall. Installed only in `spikes/sandcastle-smoke` using `npm install --ignore-scripts --no-audit --no-fund`; output: `added 7 packages in 853ms`. No global install or scripts ran.
- Package lock and fixture are local to `spikes/sandcastle-smoke`. Fixture git repo has no remote. Sandcastle made a local worktree/branch for the no-agent probe; `close()` completed.

## Exact probe and observed output

From `spikes/sandcastle-smoke`:

```sh
npm install --ignore-scripts --no-audit --no-fund
node probe.mjs
```

The first command installed the exact pinned package locally. `probe.mjs` creates a Sandcastle sandbox with `seatbelt()`, runs `cat` against the known sibling sentinel path, compares output in memory, emits only booleans and exit status, and closes the sandbox in `finally`.

Sanitized output:

```json
{
  "constructor": "ok",
  "probeExitCode": 1,
  "outsideSentinelReadable": false,
  "outsideSentinelDenied": true
}
```

This is limited evidence for the one sentinel path, not a complete isolation assessment. Sandcastle documents native network access as open (including host localhost), the host toolchain and PATH directories readable, host processes not fully hidden, and macOS detached process-group limitations. Its native profile is therefore not a VM boundary.

## Follow-up: narrow preauthenticated Codex attempt

The user authorized a retry using a task-owned credential copy. A single copy of the host `~/.codex/auth.json` was placed in a temporary directory (directory mode 700; copy mode 600), without reading or printing its contents. The native sandbox received a read-only mount of that one file and a separate writable `sessions/` directory under the temporary `CODEX_HOME`. No home directory or Keychain was mounted. The temporary directory and generated CLI state were removed after the run.

The corrected reusable harness is `spikes/sandcastle-smoke/auth-smoke.mjs`. It requires each inline Node probe to exit 0 and return valid structured output; checks effective `CODEX_HOME`, API key env absence, auth file openability, ChatGPT login status, and sentinel denial by `EACCES`/`EPERM`; then invokes `codex("gpt-6-luna")` once with a 100-second abort. It emits booleans/error codes only. API key env variables were not passed.

Command: `env CODEX_HOME_FOR_SPIKE=<private temporary directory> node auth-smoke.mjs`.

Sanitized output:

```json
{
  "hostSentinelExists": true,
  "sandboxCodeHomeMatches": true,
  "apiKeyEnvAbsent": true,
  "authFileReadable": true,
  "sentinelAccessCode": "EPERM",
  "sentinelContentMatch": null,
  "chatgptLogin": true,
  "agentRunErrorName": "Error",
  "timedOut": false
}
```

All preflight gates passed, including confirmed host sentinel existence and an `EPERM` denial inside the sandbox. Sentinel content match is `null` because the read was denied before content inspection. One explicit Luna invocation was attempted and failed immediately with a generic `Error`; the configured log file was not created, and the original catch discarded its message and stack. The exact cause is unrecoverable from that run; no inference that authentication or model selection failed is warranted. No model fallback, API billing, or further agent retry occurred. The fixture was not confirmed edited. Cleanup of the temporary auth copy and CLI state was confirmed.

Inspection of the installed v0.14.0 bundle confirms the Codex command is assembled as `codex exec --json --dangerously-bypass-approvals-and-sandbox -m <model>`. A nonzero child exit is wrapped with its exit code and stderr/parsed stream detail in Sandcastle's agent error. The first diagnostic retry exposed another harness bug before process launch: `CODEX_HOME` was passed by both sandbox and agent providers, and `mergeProviderEnv` rejects overlapping keys. The reusable harness now supplies it only through the sandbox provider and preserves only a bounded, redacted error message and stack location in a mode-600 file under `/tmp`.

### Luna execution after fixing the overlap

One `gpt-6-luna` execution was attempted after removing duplicate `CODEX_HOME`. All preflight gates passed: effective CODEX_HOME matched, API-key variables were absent, the exact auth file was readable, `codex login status` reported ChatGPT, and sentinel open failed with `EPERM`. Sandcastle started branch `spike/auth-smoke`, set up the sandbox, and launched the agent. The Codex process exited 1 with no stderr or parsed stream detail. Sanitized harness output:

```json
{
  "hostSentinelExists": true,
  "sandboxCodeHomeMatches": true,
  "apiKeyEnvAbsent": true,
  "authFileReadable": true,
  "sentinelAccessCode": "EPERM",
  "sentinelContentMatch": null,
  "chatgptLogin": true,
  "explicitModel": "gpt-6-luna",
  "failurePhase": "agent-run",
  "agentRunErrorName": "(FiberFailure) AgentError",
  "agentRunErrorCode": null,
  "agentRunErrorMessage": "codex exited with code 1:",
  "stackLocation": null,
  "diagnosticPath": "/tmp/sandcastle-auth-smoke-25917.diagnostic.txt",
  "timedOut": false
}
```

The sanitized run log contained setup completion and `Agent started`, with no diagnostic beyond that. The cause was an incomplete temporary `CODEX_HOME` mount: Codex could not create PATH aliases and initialize its app-server client. This was resolved by mounting only the task-owned temporary CODEX_HOME directory, which contains the copied auth file and generated runtime state; the user's `~/.codex` was never mounted. The next run completed successfully, as recorded below.

### Persistent-environment direct and wrapper success

For diagnosis, an owner-only temporary root was kept alive across checks and both Codex calls. Its path was `/var/folders/_l/7hsdj5516cl4pgp_pdnj84zh0000gn/T/tmp.RsZrZkoHDR`, mode 700. The task-specific `CODEX_HOME` is its `codex-home/` child, mode 700, with the auth copy mode 600 and `sessions/` writable. The separate `diagnostics/` sibling is mode 700; full raw stdout/stderr, CLI help/version, login status, and Sandcastle run logs are mode 600 there. Nothing in this temporary home is part of Git. The original auth file was not altered.

Inside one native Seatbelt sandbox, the validated preflight was: Codex version/help exit 0; `CODEX_HOME` match true; API-key environment variables absent; auth file openable; ChatGPT login true; the known outside sentinel failed with `EPERM`. Its content-match field is `null` because access was denied before reading. Direct CLI diagnostic used the exact command

```sh
codex exec --json --dangerously-bypass-approvals-and-sandbox -m gpt-6-luna
```

with stdin prompt `Do not modify any files. Reply with exactly DIAGNOSTIC-OK. Do not call tools.` It exited 0 and returned `DIAGNOSTIC-OK` in its Codex JSONL event; stdout was 357 bytes and stderr 29 bytes. No API key or model fallback was used.

On the same sandbox, `sandbox.run()` with `codex("gpt-6-luna", { captureSessions: false })` ran one iteration. Its retained log reports the agent wrote exactly `smoke-ok` to `fixture.txt`; it made no commit. The initial verifier mistakenly expected a trailing newline and printed false. An independent host byte check of the retained worktree confirmed 8 bytes, `exactSmokeOk=true`, `exactSmokeOkWithNewline=false`; the reusable verifier was corrected accordingly. The uncommitted fixture edit is preserved in `.sandcastle/worktrees/spike-debug-session/fixture.txt`. The sandbox handle and Codex process are closed; the owner-only credential and full diagnostic log directory remain in place as requested.

To clean the task-owned temporary credential and diagnostic files after review, remove the exact temporary root above. The original `~/.codex/auth.json` remains untouched. The fixture worktree can be removed separately with `git worktree remove --force .sandcastle/worktrees/spike-debug-session` from the fixture repo; that discards only this smoke's uncommitted fixture edit.

## Other work not attempted during the initial local spike

- No further model calls beyond the direct Luna diagnostic and the single Sandcastle Luna fixture run in the live debug session; earlier prelaunch/failed attempts are documented above. No API billing or provider/model fallback occurred.
- No interruption/cancellation fixtures. The four-hour plan's deterministic recovery work remains.
- No Docker installation. Native Seatbelt plus a task-owned temporary CODEX_HOME was sufficient for this smoke. No host home or Keychain was mounted.
- No dedicated OS account creation, runner registration, credential change, or GitHub mutation.

## Next step from the initial local spike

The core authentication/isolation gate passed: ChatGPT auth and Luna execution worked from the private task-owned CODEX_HOME, API-key variables were absent, and the outside sentinel was denied. The plan's next experiment is deterministic cancellation, timeout, and work recovery. Actions coordination and the review demonstration remain later gates.

## Reproduction assets and cleanup

- `spikes/sandcastle-smoke/probe.mjs`: no-agent provider and sentinel probe.
- `spikes/sandcastle-smoke/debug-session.mjs`: persistent sandbox startup, direct Codex CLI diagnostic, then Sandcastle fixture run; exact-byte verifier expects no trailing newline.
- `spikes/sandcastle-smoke/package.json` and lockfile: exact pinned project-local dependency.
- `spikes/sandcastle-smoke/workspace/`: local-only fixture repository; `outside-sentinel.txt`: harmless denial sentinel.
- Preserve the package manifest, lockfile, and probes for reproduction. The current owner-only temporary credential/log root is outside the repo and should remain until reviewed; remove it afterward with the cleanup command above. No node_modules or runtime credential data should be committed.

## Source evidence

- Sandcastle v0.14.0 provider guide documents supported imports, private HOME, hidden `~/.codex`, Keychain caveat, env pass-through, and network/process limitations: https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/sandbox-providers.md
- Sandcastle v0.14.0 run API documents `createSandbox` and reusable `sandbox.exec`: https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/run.md
- Sandcastle v0.14.0 Codex session-storage source confirms session files are copied between sandbox and host; this is session state, not login forwarding: https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/SessionStore.ts (Codex implementation is bundled in package `dist/chunk-H2PEFS4W.js`, `makeCodexSessionStorage` and `codex` provider).
- Sandcastle v0.14.0 changelog and release: https://github.com/mattpocock/sandcastle/blob/v0.14.0/CHANGELOG.md
- OpenAI Codex authentication docs distinguish ChatGPT subscription login from API-key billing, document `codex login status`, and describe Enterprise access tokens: https://developers.openai.com/codex/auth

Documentation establishes the API and limitations; the native execution and sentinel denial are direct observations. Credential-delivery preflight, direct Luna execution, and the Sandcastle Luna fixture edit passed. This does not establish complete isolation or long-term reliability.

## Follow-up: persistent Actions auth and account boundary (2026-11-09)

The later Actions setup and its first successful run are documented in [current-state.md](current-state.md). On 2026-11-09, the task-owned CODEX_HOME and diagnostics were copied from the temporary root to `$HOME/.local/share/software-factory/`; the auth file is mode 600 and its parent directories are owner-only. `.github/workflows/luna-fixture-smoke.yml` now points to those persistent paths. Manual workflow run [42605714119](https://github.com/relomy/software_factory/actions/runs/42605714119), at commit `a760cb9522b0c4c57b21a572fba8dd57771efca5`, passed in 19 seconds. It confirmed ChatGPT login, absent API-key variables, EPERM for the outside sentinel, direct Codex exit 0, and a Sandcastle fixture edit. The retained worktree `.sandcastle/worktrees/spike-actions-42605714119/fixture.txt` contains exactly the eight bytes `smoke-ok`.

The task-owned CODEX_HOME is persistent on disk, so Codex can keep refreshed ChatGPT auth state during later runs. This cache remains readable to the workflow and agent under the same account; it is not a security boundary. The runner remains a LaunchAgent under the existing admin login. The earlier setup did not create a dedicated non-admin account because `sudo -n -l` required a password. On 2026-11-09, the account script left a local `factory` record (UID 502, primary group 20) without its home directory; the record is non-admin and was preserved. `scripts/create-factory-account.sh` now uses `sysadminctl` for new accounts and can complete this exact partial record without resetting its password. Creation and verification are pending one administrator-authorized Terminal run. Runner migration and auth transfer/sign-in are separate future work; fresh Codex sign-in has not been established as mandatory. The old temporary task-owned CODEX_HOME copy and its original diagnostics remain at the temporary path; the workflow no longer uses them. The temporary diagnostics were copied to the persistent diagnostics directory. The original personal `~/.codex` was not read or modified.
