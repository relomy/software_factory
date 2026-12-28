# 0014: Native Mach grant on Sandcastle 0.18.0

Status: accepted 2026-12-04 (operator decisions on [#707](https://github.com/relomy/software_factory/issues/707), [#709](https://github.com/relomy/software_factory/issues/709) and [#710](https://github.com/relomy/software_factory/issues/710)). Supersedes [ADR 0012](0012-patch-sandcastle-for-a-review-only-browser-grant.md). Amended 2026-12-28 ([#1448](https://github.com/relomy/software_factory/issues/1448)): this repository carries a patch to Sandcastle again, for its signal handler.

## Context

ADR 0012 patched `@ai-hero/sandcastle` 0.14.0 locally because `seatbelt()` had no way to add a profile rule. Sandcastle 0.15.0 added `seatbelt({ machServices: { register, lookup } })`, which writes one `mach-register` and one `mach-lookup` allow for each listed name or trailing-`*` prefix. The #709 spike, run on this macOS host against the published 0.18.0 package, found:

- Real Chromium launches, renders and screenshots under real Seatbelt with the native grant, and fails to launch (`Target page, context or browser has been closed`) without it. Mach probes under the grant allow the rendezvous names and deny other `check_in` names and the `com.apple.*` lookups tried.
- The native rule is emitted before the blanket XPC deny; ADR 0012 required it after. The same 0.18.0 profile run under `sandbox-exec` with the allow before the deny and moved after it gave the same result, so the position made no difference. This is one macOS release and one probe; the real-Seatbelt tests would show a macOS that treats the deny differently.
- Upstream checks characters only. It accepts `com.apple.*`, `c*` and an exact name, and a `com.apple.*` lookup grant really opens `com.apple` services.
- The 0.14.0 patch fails to apply on 0.18.0 (six of seven hunks), and `postinstall` used `patch-package --error-on-fail`, so a pin to 0.18.0 alone leaves install and CI red.
- 0.18.0 silently ignores the retired `machServicePrefixes` option.

## Decision

- Pin `@ai-hero/sandcastle` exactly at 0.18.0. Delete the local patch, `patch-package`, the `postinstall` script and the CI step that ran it.
- The grant is Sandcastle's native `machServices`, with the Chromium rendezvous prefix as both `register` and `lookup` (`coordinator/browser-review-runner/browser-grant.ts`).
- ADR 0012's narrowness moves into factory code. Before a name reaches Sandcastle, `machServiceGrant` requires a dot-terminated namespace of at least three labels in letters, digits, `_` and `-`. `com.apple.`, a two-label prefix, an exact name and profile text are refused with a `TypeError`.
- The support probe now tests the native option: `seatbelt({ machServices: { lookup: ["*"] } })` must throw an error naming `machServices`. A Sandcastle that ignores the option, or fails for another reason, is unsupported, and an allowlisted review stops with an error that says to run `npm run setup`. It never runs without the grant.
- Unchanged from ADR 0012: the grant goes on the review-only sandbox scope only, and only the host-side repository-slug allowlist opts a repository in. `.factory.json` cannot.
- The host `xcrun_db` mount of [ADR 0004](0004-tmp-is-mounted-only-on-the-checks-sandbox.md) stays. 0.18.0 gives the sandbox a private `xcrun_db`, which is enough when the child keeps the sandbox environment, but an `env -i` child still fails without the host mount.

## Consequences

- No local patch to carry forward. An upgrade that changes `machServices` shows in the real-Seatbelt tests and the support probe.
- The grant still holds sandbox-wide for every matching name, as under ADR 0012. Isolation between runs through these names is untested.
- Sandcastle 0.18.0 builds the Claude print command as `claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model '<model>'` with the prompt on stdin; 0.14.0 ended in `-p -`. A test pins the shape. That the installed `claude` CLI reads stdin without `-p -` is settled only by a live run.
- Provider env is still serialized into the launcher command line on 0.18.0 and is visible in `ps` (see `docs/coordinator/claude.md`).
- [ADR 0008](0008-native-cleanup.md) is unchanged in effect: 0.14.1 also deletes the private directories on shutdown, and the kill path is unchanged.
- Reverting the change that adopted this ADR restores the 0.14.0 pin and the patch.

## Amending note 2026-12-28 ([#1448](https://github.com/relomy/software_factory/issues/1448))

"No local patch to carry forward" no longer holds. This repository carries a patch to Sandcastle 0.18.0's signal handler, `coordinator/patches/@ai-hero__sandcastle@0.18.0.patch`, so that a cancelled run can finish its own cleanup ([run-ends.md](../coordinator/run-ends.md#a-cancelled-run)). It is unrelated to the grant, which stays Sandcastle's native `machServices`.
