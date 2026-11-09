# Sandboxing the macOS Actions runner

Research date: 2026-11-09

## Answer

Yes. The GitHub Actions runner process can be launched under a custom macOS Seatbelt profile, so its workflow children would inherit that profile. This is feasible as a custom wrapper, but it is not a supported turnkey integration in the current Sandcastle 0.14.0 setup. The built-in Sandcastle `seatbelt()` provider also launches `/usr/bin/sandbox-exec`; on this macOS host, a restrictive outer profile prevents that nested launch. The existing runner should therefore not simply be wrapped in the same restrictive Seatbelt policy while continuing to use `seatbelt()` for each run.

There are two distinct layouts:

1. **Runner outside; Sandcastle Seatbelt per run (current):** Runner.Listener and Runner.Worker are unconfined by this Seatbelt profile; Sandcastle confines its command process tree with its deny-by-default profile. Its documented limits include open network access (including localhost), readable host toolchain paths, limited process visibility, and no guarantee of Keychain isolation. This is useful defense-in-depth for trusted workflow code, not a VM boundary.
2. **Runner inside one outer Seatbelt:** Runner.Listener, Runner.Worker, and workflow child processes inherit the custom outer restrictions. Sandcastle's normal `seatbelt()` constructor then probes `sandbox-exec` from inside that policy. The probe failed under a restrictive outer policy in the local check below. A viable version would have to run Sandcastle without its own Seatbelt provider (or adapt it to reuse the existing confinement), and maintain one broader profile that supports runner operation, its work and credentials, network access, updates, and job children. That profile is custom security engineering and must be validated against runner updates and the actual workflow.

## Direct evidence

The pinned `@ai-hero/sandcastle@0.14.0` package preflight invokes `/usr/bin/sandbox-exec -p '(version 1)(allow default)' -- /usr/bin/true`. If it fails with `Operation not permitted`, it explicitly reports that the process may already be in a Seatbelt sandbox and macOS may be refusing nesting. The `seatbelt()` implementation launches every command with `sandbox-exec` and its own deny-by-default profile. Source: [pinned preflight](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/seatbeltPreflight.ts), [pinned Seatbelt provider](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/sandboxes/seatbelt.ts), and [provider documentation](https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/sandbox-providers.md).

I ran two harmless nested invocations on macOS 27.2, outside the live runner:

- An outer `(allow default)` profile launching another `(allow default)` profile returned exit code 0. Nested invocation is therefore not categorically impossible.
- An outer `(deny default)` profile with only basic process execution, file read/write, and network allowances launching an inner `(allow default)` profile returned `sandbox-exec: sandbox_apply: Operation not permitted` (exit code 71). This resembles the relevant restrictive outer-policy case and confirms why an outer Seatbelt cannot be assumed to compose with Sandcastle's preflight.

These tiny checks establish the outcome for those exact profiles on this host; they do not prove what a carefully expanded production runner profile would permit.

## Runner boundary and operational tradeoffs

GitHub's runner design says Runner.Listener spawns Runner.Worker for each job and the worker runs actions as subprocesses. An outer Seatbelt applied at the listener's launch boundary is therefore a plausible way to constrain the runner's job process tree; that is an inference from the process model, not a tested end-to-end runner result. GitHub also says self-hosted runners are not clean instances per job and can be compromised by untrusted workflow code, and the runner application self-updates separately from the operating system and other software. An outer policy would need to allow the runner's own required disk and network operations, and could complicate its auto-update and service maintenance. It would not make the machine ephemeral or prevent a workflow from reading any credentials or files explicitly allowed by the profile.

References: [Actions runner process/auth design](https://github.com/actions/runner/blob/v2.338.2/docs/design/auth.md), [GitHub guidance on self-hosted runners](https://docs.github.com/en/actions/concepts/runners/self-hosted-runners), and [runner update monitoring](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/monitor-and-troubleshoot?platform=mac).

## Is a dedicated standard account still worthwhile?

No account change is a prerequisite for continuing the current trusted-main smoke. An outer Seatbelt is technically possible, so a dedicated standard account is not the only defense-in-depth option. The earlier recommendation should be narrowed: treat the separate standard account as an independent, low-complexity privilege and user-data boundary, not as a requirement imposed by Sandcastle or the only isolation option.

The current workflow and agent use the same `alewando` UID and the same durable task-owned Codex auth directory. Owner-only file modes protect those files from other users, not workflow processes running as that same user. A standard runner account would separate its home and ordinary per-user files from the admin account's home and credentials and would remove the runner process's administrator group membership. It would not replace Seatbelt; it would add a different OS permission boundary. A runner-wide Seatbelt could further constrain accessible paths, but would require explicit maintenance and a different relationship with Sandcastle. Sandcastle's current provider docs specifically caution that its native Seatbelt does not promise Keychain isolation.

For the present deliberately manual, trusted-`main` fixture workflow, keep the current per-run Sandcastle Seatbelt and defer a custom outer runner profile. Keep the runner's scope narrow and trusted. If the factory later executes less-trusted workflow content or obtains broader credentials, revisit a dedicated standard account first as the simpler additional boundary; only prototype an outer Seatbelt when there is a concrete path/operation policy and time to exercise runner registration, service startup, a full job, auth refresh, cancellation, and runner self-update. Do not treat the current sentinel test as evidence for complete process, network, Keychain, or filesystem isolation.

## Primary sources

- Sandcastle [`seatbeltPreflight.ts` at v0.14.0](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/seatbeltPreflight.ts), [`seatbelt.ts`](https://github.com/mattpocock/sandcastle/blob/v0.14.0/src/sandboxes/seatbelt.ts), and [sandbox provider guide](https://github.com/mattpocock/sandcastle/blob/v0.14.0/docs/guide/sandbox-providers.md).
- Apple [App Sandbox inheritance documentation](https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/EnablingAppSandbox.html#//apple_ref/doc/uid/DTS40011183-CH4-SW26) describes child-process sandbox inheritance for App Sandbox targets. This supports the general child-inheritance model but does not specify every behavior of the lower-level Seatbelt profiles used here.
- GitHub [`actions/runner` v2.338.2 auth design](https://github.com/actions/runner/blob/v2.338.2/docs/design/auth.md) and [self-hosted runner documentation](https://docs.github.com/en/actions/concepts/runners/self-hosted-runners).
