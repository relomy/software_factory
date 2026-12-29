# Claude subscription execution

Run (including standalone PR-head review) and Explore accept `--provider claude --model <explicit model or alias>` with
`--claude-token-file <absolute private file>`. These commands use the shared phase runner
and native Sandcastle `claudeCode()` helper. One task keeps the selected pair
through implementation, every correction and review. Fixture success does not
validate account/model availability or real model-issued tools.
See [provider acceptance](provider-acceptance.md) for the opt-in bounded runner
probe.

## Factory requests

The [factory_ops receiver](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)
runs `implement`, `explore`, `review` and `update-branch` on Claude by default, and any request
whose footer names a Claude model. The token lives in a private file on the
runner, provisioned as below, and the repository variable
`FACTORY_CLAUDE_TOKEN_FILE`, which the receiver reads, holds its absolute path.
The runner is the factory user, so the variable names that account's token
file, `/Users/factory/.factory-claude-auth/token`.

## Private provisioning

Outside the factory, run `claude setup-token` using a dedicated subscription
login. Do not paste its output into chat, a shell command, repository, dotenv,
prompt or environment export. Keep the generated token private. The factory
does not discover personal Claude logins or mount personal `.claude` storage.

For the factory user, the factory user provisioning wizard in relomy/factory_ops
(stage 3) does this and writes `/Users/factory/.factory-claude-auth/token`.
By hand, create a directory owned by the account that runs the coordinator, outside all repositories, factory runtime,
cache, diagnostics and host temporary directories. Mode must be 0700; the
regular token file must be 0600 with no symlink. For example, in a private
terminal, start `python3` and enter the following Python statements. The token
itself is entered only at the hidden `getpass` prompt, never in REPL history:

```python
import getpass, os, pathlib
directory = pathlib.Path.home() / ".factory-claude-auth"
directory.mkdir(mode=0o700, exist_ok=True)
assert not directory.is_symlink()
assert directory.stat().st_uid == os.getuid()
os.chmod(directory, 0o700)
token = getpass.getpass("Subscription setup-token (hidden): ").strip()
fd = os.open(directory / "token.new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as stream:
    stream.write(token)
os.replace(directory / "token.new", directory / "token")
del token
```

Exit Python, clear the clipboard if used, then run:

```text
node coordinator/cli.ts explore --repo /path/to/source --issue 123 --provider claude --model sonnet --claude-token-file /absolute/private/directory/token --deadline-minutes 5
```

The token is read privately immediately before the first native invocation.
The reader checks and reads the same open file descriptor, without following a
final-component symlink. Path containment and parent checks assume trusted
private directories and a trusted same-user environment; they do not prevent
concurrent ancestor replacement.
Sandcastle keeps the same agent options for every resumed turn. Neither the secret nor its input path is saved in execution configuration.
For supported task recovery, supply the private token file again; the saved
requested provider/model remains authoritative, and conflicting overrides refuse.
Failed standalone PR-head reviews still require a fresh run.
Native auth is delivered only in the agent-provider `CLAUDE_CODE_OAUTH_TOKEN` env;
ordinary exec, setup, checks and baseline providers receive none. The coordinator
never exports it, so host publication does not inherit it. Ambient/dotenv OAuth,
API keys, alternate auth and billing endpoints are refused. No provider or model
fallback occurs. A generic native failure deliberately avoids forwarding raw
launcher/provider text into reports; inspect owner-only diagnostics locally.
The pinned parser cannot reliably classify quota/reset/auth/transport errors.

Setup-tokens are long-lived (the setup flow describes their expiry, historically
one year), not automatically renewed by this runner. Record the issued expiry
privately, provision a replacement before it, and repeat the hidden-input steps
to replace the file atomically. Revoke the dedicated authorization through the
Claude account's connected-app/security controls on expiry, retirement or
suspected disclosure; deleting the local file or logging out alone must not be
treated as remote token revocation. Confirm revocation in the account controls
and provision fresh authorization if continuing. See the official
[authentication](https://code.claude.com/docs/en/authentication) and
[environment reference](https://code.claude.com/docs/en/env-vars).

## Sandbox, evidence and residual exposure

The model keeps the existing Seatbelt boundary, with no host `/tmp` grant.
`CLAUDE_CODE_TMPDIR`, `TMPDIR` and `TMPPREFIX` point at existing task-owned
temporary storage. Native unattended execution explicitly uses
`permissionMode: bypassPermissions`; Seatbelt remains the outer boundary.
Agent commits use the factory host account's git identity (the operator's, per
[ADR 0013](../adr/0013-github-app-installation-token-as-the-writer-identity.md))
and carry no AI co-author trailer: the Claude command carries `--settings` with
blank `attribution`. The same `--settings` sets `showThinkingSummaries: true`, so
the captured session transcripts and each phase's `.stream.jsonl` diagnostics
file carry thinking summaries (a very short thought can still have an empty one);
without it Claude Code saves thinking blocks with only a signature.
Every Claude phase starts with `--disable-slash-commands`, which drops Claude Code's built-in skills (`code-review`,
`security-review`, `simplify`, ...), with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, which drops the auto-memory
instructions, with `ENABLE_TOOL_SEARCH=false` (a trial for [#1459](https://github.com/relomy/software_factory/issues/1459):
it turns off on-demand tool loading, which a local fake-API test showed in the request; whether it stops calls to tools
that do not exist is not yet known), and with `--tools Bash,Read,Edit,Write`, the only built-in tools it gets; a phase with a result schema
also gets `StructuredOutput`. So no phase starts a subagent, searches or fetches the web with a built-in tool, or loads
tools on demand, and a tool a newer CLI adds does not reach a phase.
`coordinator/sandcastle-runner-claude-tools.test.ts` fails if a prompt under `coordinator/prompts/` names another tool
it knows; a tool that test does not list goes unnoticed.
Every Claude phase's shell is still zsh, with two options set through `ZDOTDIR`, and its `Bash` tool has a hook. Codex runs get neither.

- `ZDOTDIR` names `<runtime>/tmp/agent-*/claude-shell`, whose `.zshenv` holds `setopt SH_WORD_SPLIT NO_NOMATCH`: an unquoted `$F` splits as in bash, and an unmatched glob such as `--include=*.ts` is passed through instead of failing. It is in the model's provider `env` only, so the checks, setup commands and the hook gate do not get it. The host's own zsh startup files are no longer read from `ZDOTDIR`; `PATH` and the other variables are unchanged. The preflight runs its zsh probe with the same `ZDOTDIR` and fails the phase when `$F` does not split or the glob fails. The shell is not bash: macOS ships bash 3.2, which fails on `m="$(cat <<'EOF' … EOF)"` when the text holds an apostrophe and garbles an unbalanced `)`, and agents write commit messages that way.
- A `PreToolUse` hook for `Bash`, in the same inline `--settings`, runs `claude-bash-hook.ts` (a copy beside the `.zshenv`, run with the coordinator's node). It blocks the whole command, so nothing after a failed backup runs, when it has a redirect to `/tmp/…` or `/private/tmp/…`, or `cp`, `mv`, `tee`, `touch`, `mkdir` or `mktemp` with a destination there, also in a `&&`, `;` or `|` chain. The model sees a message telling it to use `$TMPDIR`. A command that only mentions `/tmp` (`rg "/tmp" docs`, a commit message, heredoc text) and the task's own `<runtime>/tmp/agent-*` are allowed, and so is a command the hook cannot parse: the sandbox still denies that write.

Tests: `coordinator/claude-bash-hook.test.ts`, `coordinator/sandcastle-runner-agent-preflight.test.ts`, and the Seatbelt test in `coordinator/setup-seatbelt.test.ts`.

The runner passes `CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB=0`; its effect is
not established. The documented `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` can force
default permissions and break unattended tools. Do not rely on subprocess
scrubbing to protect the token.
In a direct Claude CLI 2.1.322 test, `=1` with `--allowedTools Bash` hid a
canary credential and still allowed a file repair; `=0` left the canary visible.
Neither used a real token or Sandcastle.

Sandcastle 0.18.0, as 0.14.0 did, serializes provider env into launcher shell
text (`export KEY='value'; ...` ahead of the agent command): the token is still
visible in `ps` command lines on the host while a turn runs. Same-user model code and host observers are not excluded by
owner-only files. Never dump commands or environments. Use dedicated auth,
private sessions/evidence, review outgoing artifacts for copied secrets, and
rotate/revoke after suspected disclosure. Raw sessions and native diagnostics
are local evidence, never automatic report attachments. Structured model output
still needs operator artifact review; copied secrets can enter authored files or
prose. Existing mounted Codex credential hardening is outside #164.

Native Claude host sessions are captured under the task diagnostics directory's
`claude-sessions/` (0700, files 0600). Native capture/import/resume and
provider-specific user-message lookup retain every resumed turn's prompt/run
evidence. Requested aliases stay authoritative; resolved assistant-model evidence
is optional and becomes unknown on missing, malformed or conflicting records.
Personal sessions are never searched or removed.

Native close is best-effort process-group cleanup, not proof that every descendant
stopped. A successful close permits normal completion and lease release. An actual
close error or timeout retains exclusion and work; Explore does not publish after
such a failure. Inspect the execution before clearing a retained lease. Captured
sessions and native temporary material remain private. A detached writer can race
session capture or deletion, so a captured session is not necessarily a complete
final snapshot. Personal sessions remain outside this cleanup. See
[sandbox boundaries](sandbox-boundaries.md) and [ADR 0008](../adr/0008-native-cleanup.md).
