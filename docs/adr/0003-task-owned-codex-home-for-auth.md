# Task-owned CODEX_HOME for model auth, mounted into Seatbelt

Status: accepted 2026-11-09 (commit 40c32ba); revisit if a second provider is added.

## Context

Sandcastle's `codex()` and `claudeCode()` helpers are CLI launch adapters. They set command-line options and pass provider `env`; they do not discover host logins, copy credential stores or broker subscription auth (checked against `@ai-hero/sandcastle@0.14.0`). `seatbelt()` gives each sandbox a private home and temp directory and mounts only what the caller lists.

A Codex ChatGPT subscription login lives in `auth.json` under `CODEX_HOME`. The CLI refreshes the tokens during use, so it needs a writable location. API-key sign-in is billed per use and must not be selected silently.

## Decision

- The factory points `CODEX_HOME` at a task-owned directory and mounts it into the Seatbelt sandbox at the same path (`nativeSandboxOptions` in `coordinator/native-sandbox-options.mjs`). Codex reads and refreshes file-based ChatGPT auth there between runs.
- The runner refuses the personal `~/.codex` directory, and requires an `auth.json` that is a regular file owned by the operator.
- Provider API keys and base URLs (`DISALLOWED_PROVIDER_ENV` in `coordinator/provider-credentials.mjs`) are denied; there is no API fallback.
- Use the `codex()` helper for runs. Direct `codex exec` is a diagnostic to separate CLI auth problems from orchestration, not an execution path.
- A second provider needs its own decision on credential delivery first. Claude Code's `/login` store is not inherited under the private sandbox home; its `claude setup-token` OAuth token is a one-year credential and an API key bills by use.

## Consequences

- The model sandbox holds a subscription credential. Sandbox boundaries are described in `docs/coordinator/sandbox-boundaries.md`.
- The operator provisions and renews the task-owned auth directory.
