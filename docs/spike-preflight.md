# Sandcastle / Codex spike preflight (superseded by `docs/spike-results.md`)

Date: 2026-11-09
Status: Preflight only; no packages installed, credentials read or changed, or GitHub resources modified.

## Finding

The documentation inspected by the delegated preflight covers `@ai-hero/sandcastle` v0.13.0. A subsequent `npm view @ai-hero/sandcastle version` returned 0.14.0; inspect that release before selecting the execution pin. Its native macOS provider is `seatbelt()` from `@ai-hero/sandcastle/sandboxes/seatbelt`; Codex is created with `codex(model)` from `@ai-hero/sandcastle`. The documented macOS provider requires macOS 14+ and `/usr/bin/sandbox-exec`, both reported present on the Mac mini. Sandcastle documents that macOS refuses nested Seatbelt sandboxes. A direct host probe, `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`, exited 0. Therefore this harness has not demonstrated the nesting restriction; Sandcastle initialization remains an empirical check.

The documented no-container provider uses a private home directory. Subscription authentication normally lives in the Codex CLI's local credential store (OS credential store or `~/.codex/auth.json`), and the Codex provider documentation does not establish that ChatGPT subscription credentials can safely/automatically reach the private sandbox. The experiment must test this without copying or printing credentials. Do not assume successful execution proves subscription billing: confirm `codex login status` before and after and make the task output/model visible.

## Observed host inputs

- Mac mini: arm64 macOS 27.2; Node v26.13.0; Codex CLI 0.167.0.
- `codex login status` reports ChatGPT authentication (no auth contents inspected).
- `/usr/bin/sandbox-exec` exists; Docker is absent.
- Existing account is `alewando`, not a dedicated execution account. This is unresolved isolation input. No Docker installation was performed. Reported free disk: 152 GiB on a 228 GiB disk; there is no existing `~/.docker` or Docker Desktop data directory.
- The expected wiki index `~/.agents/wiki/software_factory/index.md` is absent.

## Authentication and model requirements

OpenAI Codex documentation distinguishes ChatGPT sign-in (subscription access) from API-key sign-in (usage-based billing); the CLI reports its active mode with `codex login status`. Browser login is the normal interactive setup. For supported trusted enterprise automation, Codex access tokens are a separate option, subject to workspace permission; no token setup is authorized in this preflight. An API key is explicitly unsuitable because it uses standard API pricing.

Sandcastle invokes Codex as a CLI agent and accepts the exact model string as `codex(model)`, forwarding it to the CLI. Proposal: set the model explicitly in the harness as `codex("gpt-6-luna")` and also pass `--model gpt-6-luna` in any direct Codex CLI smoke call. This satisfies the requested Luna selection at the invocation boundary. **Unknown:** official Codex auth documentation does not establish that this host's CLI/account exposes the `gpt-6-luna` model identifier to `codex exec`; validate model availability before spending a request. No fallback model or API key is permitted. If the model is rejected, stop and report the exact rejection.

## Smallest useful next experiment

Run only after the execution account and isolation route are settled. Use a disposable local fixture repo, no application repo, no GitHub remote, and a one-line sentinel file in a sibling directory. First make a no-agent provider probe, then invoke the model once only if the provider and auth checks pass.

Suggested harness (in a temporary scratch project with `@ai-hero/sandcastle@0.13.0` pinned):

```ts
import { run, codex } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

const result = await run({
  agent: codex("gpt-6-luna"),
  sandbox: seatbelt(),
  prompt:
    "Edit only fixture.txt to contain exactly: smoke-ok. Do not run other commands.",
  branchStrategy: "none",
  maxIterations: 1,
});
console.log(`status=${result.status}`);
```

Before that call, record only `codex --version`, `codex login status`, `node --version`, the pinned Sandcastle version, and the boolean result of the `seatbelt()` constructor check. Then check the fixture diff and confirm the sibling sentinel could not be read. Never print environment variables, credential-store contents, home directory listings, or session files. If nested Seatbelt fails, do not try to bypass the parent sandbox; repeat from a deliberately provisioned direct runner only after approval and account isolation are resolved.

## Native vs Docker

Prefer native Seatbelt on a direct Mac runner: it needs no image or daemon and has no Docker disk footprint. The direct sandbox-exec probe succeeded in this harness; Sandcastle itself has not yet been tested. Sandcastle's documented Docker provider is the practical fallback for a container boundary, but Docker is currently unavailable. If Docker is later chosen, constrain Docker Desktop disk image allocation to a small disposable-spike cap (suggested 20 GiB initially; retain at least 100 GiB free from the reported 152 GiB), put the image/data directory in a task-owned location, avoid downloading large base images, and record actual image/data growth. These are operational budget suggestions, not Sandcastle defaults. Docker does not itself solve ChatGPT subscription credential forwarding; test that separately and never mount the whole host home or Keychain.

## Unknowns / blockers

1. Whether Sandcastle v0.13.0's Codex session/auth transfer supports the existing ChatGPT subscription login through native Seatbelt without exposing host credentials or requiring an interactive login. Upstream documentation reviewed does not establish this.
2. Whether `gpt-6-luna` is accepted by this installed Codex CLI/account for `codex exec`.
3. Whether `seatbelt()` can be initialized from the actual future launchd/Actions runner context outside the current Codex Seatbelt. The direct sandbox-exec probe succeeded; do not assume rejection without testing Sandcastle.
4. Whether the experiment must wait for a dedicated account; current account is the human account, contrary to the spike plan's dedicated-account execution boundary.
5. Docker Desktop is absent. User authorized installation if useful, but native Sandcastle initialization has not yet been tested; do not install until there is a concrete Docker experiment and disk budget.

## Source notes

- Sandcastle release v0.13.0: native `seatbelt()` and `bwrap()` providers; macOS requirements, nested Seatbelt limitation, and Codex session capture details: https://github.com/mattpocock/sandcastle/releases/tag/v0.13.0
- Sandcastle v0.13.0 provider guide: https://github.com/mattpocock/sandcastle/blob/v0.13.0/docs/guide/sandbox-providers.md
- Sandcastle v0.13.0 run API and `codex(model)` parameter: https://github.com/mattpocock/sandcastle/blob/v0.13.0/docs/guide/run.md
- OpenAI Codex authentication: https://developers.openai.com/codex/auth

Documentation establishes the interfaces and the nested-sandbox constraint. Credential availability and Luna model acceptance remain empirical gates; no experiment has yet been run.
