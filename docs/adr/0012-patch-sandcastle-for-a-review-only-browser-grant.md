# 0012: Patch Sandcastle for a review-only browser grant

Status: accepted 2026-11-28 (operator decisions on [#482](https://github.com/relomy/software_factory/issues/482)).

Superseded by [ADR 0014](0014-native-mach-grant-on-sandcastle-0-18.md).

## Context

A reviewer needs headless Chromium to validate UI changes ([#481](https://github.com/relomy/software_factory/issues/481)). Under Seatbelt, Chromium aborts at startup: its parent registers a Mach service named `org.chromium.Chromium.MachPortRendezvousServer.<pid>` and the profile denies it. A model-free spike showed that allowing `mach-register` and `mach-lookup` for that name prefix is enough.

[ADR 0002](0002-sandcastle-is-the-execution-layer.md) makes Sandcastle the execution layer: the factory does not reimplement sandbox machinery. `seatbelt()` in `@ai-hero/sandcastle` 0.14.0 and 0.14.1 accepts only `env`, `mounts` and an output limit. It has no way to add a profile rule.

## Decision

- Patch the pinned `@ai-hero/sandcastle@0.14.0` locally with `patch-package` (a patches directory under the coordinator, applied by the coordinator's `postinstall`). The patch adds one option, `machServicePrefixes`. For each prefix the patch itself writes `(allow mach-register mach-lookup (global-name-prefix "<prefix>"))`, after the blanket XPC `mach-lookup` deny and before the read-only path denies. A prefix must be a dot-terminated namespace of at least three labels in letters, digits, `_` and `-`, so the option cannot carry profile text, match every name or open a whole vendor namespace such as `com.apple.`. With no prefix the profile is byte-identical to the published package's (a profile identity test, since deleted). An option taking arbitrary profile rules was rejected: it could express any grant. Also rejected: a Sandcastle fork (release machinery for one option, upstream churn, against ADR 0002), and running Chromium on the host over CDP (it would render the head under review outside Seatbelt). Nothing is filed upstream. A factory-owned Seatbelt provider was rejected: it would reimplement what ADR 0002 leaves to Sandcastle.
- The factory passes exactly one prefix, the Chromium rendezvous names (`coordinator/browser-review-runner/browser-grant.ts`).
- The grant goes on a review-only sandbox scope, opened for one review phase and closed after it, like the checks scope. It never goes on the shared model sandbox.
- A host-side allowlist keyed by GitHub repository slug opts a target in. `.factory.json` cannot, so a head under review cannot grant itself the capability.

## Consequences

- The grant holds sandbox-wide for every matching name: any process in the review sandbox can register or look up a rendezvous name, including that of a Chromium outside this run if it knows the pid. Isolation between runs through these names is untested.
- A 0.14 upgrade must carry the patch forward. `patch-package --error-on-fail` fails the install, and CI, when it no longer applies.
- This mechanism ends at Sandcastle v1. The patch targets the compiled output of 0.14.0 and will not carry over, so a v1 upgrade must either upstream a narrow option or re-decide the mechanism. Nothing is filed upstream for now (operator decision, 2026-11-28).
- A checkout installed with `--ignore-scripts` is unpatched, and unpatched Sandcastle ignores an option it does not know. The factory therefore asks the installed `seatbelt()` for the option before it builds the runner of an allowlisted review, and stops with an error that says to run `npm run setup`. It never runs such a review without the grant. Other runs are unaffected.
- [ADR 0004](0004-tmp-is-mounted-only-on-the-checks-sandbox.md) is unchanged: the review sandbox has no host `/tmp`. [ADR 0008](0008-native-cleanup.md) is unchanged: Chromium starts in its own process group, so closing the sandbox is not proof that it stopped; it exits when the process driving it dies.
