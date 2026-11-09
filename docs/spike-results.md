# Sandcastle / Codex local spike result

Date: 2026-11-09
Status: Partial; native isolation probe passed, subscription-authenticated Codex run not attempted.
Scope: local disposable fixture only; no app repo, credentials, Docker, Actions, or GitHub touched.

## Result

Sandcastle `@ai-hero/sandcastle@0.14.0` successfully constructed and ran its native macOS `seatbelt()` sandbox from this Codex execution context. A command inside it could not read a known sentinel file located beside (outside) the fixture repository. This disproves the earlier assumption that the present harness necessarily prevents nested Sandcastle Seatbelt startup; the direct provider check is the relevant evidence.

The one-agent smoke is blocked at authentication delivery, not provider startup or model selection. Sandcastle's v0.14.0 provider guide says native sandboxes use a fresh private home, hiding host `~/.codex` logins, and specifically cautions that Seatbelt does not promise isolation from the macOS Keychain. The Sandcastle Codex provider exposes an `env` option and transfers Codex session files, but source/docs do not establish a supported safe way to transfer the existing ChatGPT subscription login. An API key would switch to usage-based billing, prohibited by the plan. No auth directory or Keychain was read, mounted, copied, or printed. No Codex request was made.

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
{"constructor":"ok","probeExitCode":1,"outsideSentinelReadable":false,"outsideSentinelDenied":true}
```

This is limited evidence for the one sentinel path, not a complete isolation assessment. Sandcastle documents native network access as open (including host localhost), the host toolchain and PATH directories readable, host processes not fully hidden, and macOS detached process-group limitations. Its native profile is therefore not a VM boundary.

## Follow-up: narrow preauthenticated Codex attempt

The user authorized a retry using a task-owned credential copy. A single copy of the host `~/.codex/auth.json` was placed in a temporary directory (directory mode 700; copy mode 600), without reading or printing its contents. The native sandbox received a read-only mount of that one file and a separate writable `sessions/` directory under the temporary `CODEX_HOME`. No home directory or Keychain was mounted. The temporary directory and generated CLI state were removed after the run.

The corrected reusable harness is `spikes/sandcastle-smoke/auth-smoke.mjs`. It requires each inline Node probe to exit 0 and return valid structured output; checks effective `CODEX_HOME`, API key env absence, auth file openability, ChatGPT login status, and sentinel denial by `EACCES`/`EPERM`; then invokes `codex("gpt-6-luna")` once with a 100-second abort. It emits booleans/error codes only. API key env variables were not passed.

Command: `env CODEX_HOME_FOR_SPIKE=<private temporary directory> node auth-smoke.mjs`.

Sanitized output:

```json
{"hostSentinelExists":true,"sandboxCodeHomeMatches":true,"apiKeyEnvAbsent":true,"authFileReadable":true,"sentinelAccessCode":"EPERM","sentinelContentMatch":null,"chatgptLogin":true,"agentRunErrorName":"Error","timedOut":false}
```

All preflight gates passed, including confirmed host sentinel existence and an `EPERM` denial inside the sandbox. Sentinel content match is `null` because the read was denied before content inspection. One explicit Luna invocation was attempted and failed immediately with a generic `Error`; the configured log file was not created, and the original catch discarded its message and stack. The exact cause is unrecoverable from that run; no inference that authentication or model selection failed is warranted. No model fallback, API billing, or further agent retry occurred. The fixture was not confirmed edited. Cleanup of the temporary auth copy and CLI state was confirmed.

Inspection of the installed v0.14.0 bundle confirms the Codex command is assembled as `codex exec --json --dangerously-bypass-approvals-and-sandbox -m <model>`. A nonzero child exit is wrapped with its exit code and stderr/parsed stream detail in Sandcastle's agent error. The source does not reveal which failure occurred in the old run. The reusable harness now preserves only a bounded, redacted error message and stack location in a mode-600 file under `/tmp`, and prints the same sanitized fields; no new model call was made to obtain them.

## Other work not attempted

- No additional agent run, model availability request, Codex billing, or subscription-auth transfer beyond the single failed Luna invocation above.
- No interruption/cancellation fixtures. The auth gate stopped further experiments; the four-hour plan's deterministic recovery work remains.
- No Docker installation. Docker would not resolve the auth question without a supported way to expose credentials to the container. Do not mount all of the host home or Keychain. The previously suggested disk cap was only an operational suggestion, not validated configuration.
- No dedicated OS account creation, runner registration, credential change, or GitHub mutation.

## Auth blocker and next step

Documented auth choices are: existing ChatGPT session login (present on the host, stored through Codex's configured local credential mechanism), API key (usage-based billing, disallowed), or—in eligible ChatGPT Enterprise workspaces—Codex access token for trusted automation. The Codex auth documentation describes supplying such an access token to `codex login --with-access-token`; it does not provide a supported way for this task to retrieve the existing ChatGPT credential noninteractively without handling that secret. Do not derive or copy a token from host auth storage.

The next step is to establish an isolated subscription login or another narrowly scoped credential-delivery mechanism supported by the pinned tools. This is an unresolved integration input, not evidence that unattended subscription use is unsupported or requires Enterprise. Do not expose the entire host home or Keychain, enable API billing, or extract personal tokens. Docker may supply a stronger boundary, but does not itself provide authentication.

## Reproduction assets and cleanup

- `spikes/sandcastle-smoke/probe.mjs`: no-agent provider and sentinel probe.
- `spikes/sandcastle-smoke/package.json` and lockfile: exact pinned project-local dependency.
- `spikes/sandcastle-smoke/workspace/`: local-only fixture repository; `outside-sentinel.txt`: harmless denial sentinel.
- Preserve the package manifest, lockfile, and probe for reproduction. Disposable fixture Git metadata, generated worktrees, and node_modules may be removed after inspection. No node_modules or runtime credential data should be committed.

## Source evidence

- Sandcastle v0.14.0 provider guide documents supported imports, private HOME, hidden `~/.codex`, Keychain caveat, env pass-through, and network/process limitations: https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/sandbox-providers.md
- Sandcastle v0.14.0 run API documents `createSandbox` and reusable `sandbox.exec`: https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/run.md
- Sandcastle v0.14.0 Codex session-storage source confirms session files are copied between sandbox and host; this is session state, not login forwarding: https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/SessionStore.ts (Codex implementation is bundled in package `dist/chunk-H2PEFS4W.js`, `makeCodexSessionStorage` and `codex` provider).
- Sandcastle v0.14.0 changelog and release: https://github.com/mattpocock/sandcastle/blob/v0.14.0/CHANGELOG.md
- OpenAI Codex authentication docs distinguish ChatGPT subscription login from API-key billing, document `codex login status`, and describe Enterprise access tokens: https://developers.openai.com/codex/auth

Documentation establishes the API and limitations; the native execution and sentinel denial are direct observations. Subscription credential delivery and Luna model availability remain unverified.
