# Sandcastle 0.18.0 and the local Seatbelt patch (2026-12-04)

Spike for [#709](https://github.com/relomy/software_factory/issues/709), part of [#707](https://github.com/relomy/software_factory/issues/707). Question: can `@ai-hero/sandcastle` 0.18.0 replace the local 0.14.0 patch ([ADR 0012](../adr/0012-patch-sandcastle-for-a-review-only-browser-grant.md))? Every answer below comes from this macOS host or from the published 0.18.0 tarball, not from release notes. No product code changed.

## Answers

| #   | Question                    | One-line answer                                                                                                                                                                                                                        |
| --- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Patch hunks                 | 6 of 7 hunks (option type, rule, four plumbing hunks) are covered natively by `machServices`; the seventh, the namespace validation, is covered only partly. Five of the six `seatbelt.js` hunks and the `.d.ts` hunk no longer apply. |
| 2   | Does the native grant work? | Yes. With the factory's prefix as `machServices`, real Chromium launches, renders and screenshots under real Seatbelt; without it Chromium fails. The rule sits before the XPC deny and that does not matter.                          |
| 3   | Narrowness                  | Upstream does not enforce a namespace: it accepts `com.apple.*`, `c*` and exact names. The factory must keep ADR 0012's check in its own code, before it hands `<prefix>*` to Sandcastle.                                              |
| 4   | Token exposure              | Still true in 0.18.0. Agent provider env is still rendered as `export KEY='value'; ...` in the launcher command line, visible to `ps`.                                                                                                 |
| 5   | `xcrun_db`                  | Partly. The private default makes Git work when the child inherits the sandbox environment. A child that clears its whole environment still fails without the host mount, so keep the mount.                                           |
| 6   | Other changes after 0.14.0  | No exported API removed or changed for what the factory uses. Behavior changes: the `claude` print command loses `-p -`, new default env and PATH, shutdown removes the private directory, wider container-engine denies.              |

Recommendation: **(a) native grant, patch deleted**, with the prefix check moved into factory code. #710 (pin 0.18.0) cannot land alone, and #711 (native grant) cannot land without it, so merge them as one change.

## Method

Packages were fetched with `npm pack` and installed with `npm install --ignore-scripts` into new scratch directories outside the repository (0.14.0, 0.18.0, and unpacked tarballs of 0.14.1 to 0.17.0). Harness scripts import Sandcastle from those installs by absolute path; nothing under the repository's `node_modules` was touched. The harness mirrors `coordinator/seatbelt-mach-fixtures.ts` (`createWorktree`, then `seatbelt(options)`, then `exec`) and uses the probe script of `coordinator/browser-startup.ts` verbatim. Real Seatbelt, no model, no credential. Host: macOS (Darwin 27.2.0), Node v26.14.0, Playwright 1.65.1 provisioned under the factory's browser-tools root.

Evidence is under `~/.agents/wiki/software_factory/attachments/spike-709/` (the operator's agent wiki; the file named in each section). `harness/` there holds the scripts that produced it.

The three claims taken from release notes are all confirmed by the tarballs: `machServices` first appears in 0.15.0 (`q6-seatbelt-symbols-by-version.txt`), the private `xcrun_db` default and `CLAUDE_CODE_TMPDIR` in 0.14.2 (same file), and the 0.14.0 patch fails on 0.18.0 for 6 of 7 hunks (`q1-patch-apply-on-copy-0.18.0.txt`).

## 1. The seven patch hunks

`patch -p1` of `coordinator/patches/@ai-hero+sandcastle+0.14.0.patch` on a copy of the 0.18.0 files: `seatbelt.d.ts` hunk 1 fails; `seatbelt.js` hunk 1 succeeds at an offset of 98 lines and hunks 2 to 6 fail (`q1-patch-apply-on-copy-0.18.0.txt`). On 0.14.0 it applies cleanly (`q1-patch-dry-run-0.14.0.txt`). The patch's headers name the nearest function, not what the hunk does, so this table goes by content.

| Hunk (order in the patch)                                          | What it does for the factory                                                                                                                         | 0.18.0                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seatbelt.d.ts`: option type                                       | Adds `machServicePrefixes?: readonly string[]`                                                                                                       | Native: `machServices?: { register?, lookup? }` (`seatbelt.d.ts`). Different name and shape, no namespace constraint in the type.                                                                                           |
| `seatbelt.js` `buildSeatbeltPolicy` (header `buildSeatbeltPolicy`) | Writes `(allow mach-register mach-lookup (global-name-prefix "<prefix>"))` per prefix after the XPC deny                                             | Native: `machServiceRules` in `optInRules` writes one `mach-register` allow and one `mach-lookup` allow, from `seatbeltMachServices`, **before** the XPC deny (`q2-profile-0.18.0-machservices-grant.txt`).                 |
| `sandboxSetup` signature (header `realMount`)                      | Threads the prefixes into `sandboxSetup`                                                                                                             | Native: `sandboxSetup(options, dirs, provider)` takes the provider config.                                                                                                                                                  |
| `sandboxSetup` policy input (header `sandboxSetup`)                | Passes the prefixes into `buildSeatbeltPolicy`'s input                                                                                               | Native: `machServices: provider.machServices`.                                                                                                                                                                              |
| `prepare` (header `runInSeatbelt`)                                 | Threads the prefixes through `prepare`                                                                                                               | Native: `prepare(options, config)`.                                                                                                                                                                                         |
| `createHandle` config (header `reportedDirs`)                      | Reads the prefixes from the handle config                                                                                                            | Native: `createHandle(options, { ...config, maxTailChars })`.                                                                                                                                                               |
| `seatbelt()` (header `createHandle`)                               | Validates each prefix (dot-terminated, 3 or more labels of `[A-Za-z0-9_-]`) with a `TypeError`, before `assertSeatbeltUsable`, and builds the config | **Partly.** `checkMachServices` runs in `providerConfig`, also before `assertSeatbeltUsable`, but only rejects whitespace, control characters, quotes, backslashes, parens, semicolons and a misplaced `*`. See question 3. |

The patch's other guarantee, a profile byte-identical to the published package's when no prefix is given, has no 0.18.0 equivalent to test: with no `machServices` the 0.18.0 profile has no opt-in block at all (`q2-profile-0.18.0-no-grant.txt` against the granted profile differs only by that block). `coordinator/seatbelt-profile-identity.test.ts` pins the 0.14.0 file hash and would be deleted.

## 2. Does the native grant let Chromium start?

Yes, on this host. The review sandbox options were built as the factory builds them (`grantBrowser`): the browser tooling directory mounted read-only, `PLAYWRIGHT_BROWSERS_PATH` set, and the factory's prefix as both `register` and `lookup`: `org.chromium.Chromium.MachPortRendezvousServer.*`.

| Case                                                             | Result                                                                        | File                                     |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------- |
| 0.18.0, `machServices` grant, launch + `setContent` + screenshot | exit 0, `FACTORY_BROWSER_READY`                                               | `q2-chromium-0.18.0-granted.txt`         |
| 0.18.0, no grant (same mounts and env)                           | exit 1, `browserType.launch: Target page, context or browser has been closed` | `q2-chromium-0.18.0-ungranted.txt`       |
| 0.14.0 with the local patch (control)                            | exit 0, `FACTORY_BROWSER_READY`                                               | `q2-chromium-0.14.0-patched-control.txt` |

The Mach probes of `coordinator/seatbelt-mach-rules.test.ts` (bootstrap `check_in` and `look_up` return codes, 0 allowed and 1100 denied), run in a 0.18.0 sandbox:

| Probe                                                                                                                 | Granted | No grant   |
| --------------------------------------------------------------------------------------------------------------------- | ------- | ---------- |
| `check_in` and `lookup` of `org.chromium.Chromium.MachPortRendezvousServer.<pid>`                                     | 0, 0    | 1100, 1100 |
| `check_in` of `org.chromium.Chromium.Unrelated.<pid>` and `org.factory.unrelated.<pid>`                               | 1100    | 1100       |
| `lookup` of `com.apple.system.opendirectoryd.api`, `com.apple.pasteboard.1`, `com.apple.coreservices.launchservicesd` | 1100    | 1100       |

(`q2-mach-0.18.0-granted.txt`, `q2-mach-0.18.0-ungranted.txt`.)

**Rule order.** ADR 0012 places the rule after the blanket `(deny mach-lookup (xpc-service-name-prefix ""))`; 0.18.0 emits it before. This does not change the result: the same 0.18.0 profile run under `sandbox-exec` with the allow before the deny and with it moved after the deny gives `check_in` 0 and `lookup` 0 both ways (`q2-rule-order-sandbox-exec.txt`). So on this host the XPC deny does not override a `global-name-prefix` allow in either position, and the ADR's reasoning, that the allow must follow the deny, is not needed for these names. This is one macOS release and one probe; a future macOS could treat the XPC deny differently, which the existing real-Seatbelt tests would show.

## 3. Narrowness

Upstream validates characters only. `NAME = /^[^\s\p{Cc}"\\();*]+\*?$/u` (`dist/sandboxes/seatbelt.js`, `checkMachServices`) accepts an exact name or a trailing-`*` prefix. Against it (`q3-upstream-name-validation.txt`): accepted are `org.chromium.*`, `com.apple.*`, `c*`, `org..x.*`, `.org.x.*` and `com.apple.system.opendirectoryd.api`; rejected are `*`, `**`, the empty string, quotes, parens, semicolons, backslashes, whitespace and a `*` that is not last. A grant of `lookup: ["com.apple.*"]` really opens it: in a sandbox with that grant `com.apple.pasteboard.1`, `com.apple.coreservices.launchservicesd` and `com.apple.system.opendirectoryd.api` all returned 0 (`q2-mach-0.18.0-wide-names-unvalidated.txt`).

So upstream gives no namespace floor, and ADR 0012's property (an option that cannot open a whole vendor namespace) must live in the factory. Smallest form: keep the patch's rule as a function in `coordinator/browser-grant.ts`, applied to the constant before it builds the option:

```ts
// ADR 0012: a dot-terminated namespace of at least three labels, no profile text.
const NAMESPACE = /^(?:[A-Za-z0-9_-]+\.){3,}$/u;
machServices: { register: [`${prefix}*`], lookup: [`${prefix}*`] }
```

Run on the string entries of the existing `TOO_WIDE` list of `seatbelt-mach-rules.test.ts` (`q3-factory-side-check-vs-upstream.txt`), the factory rule rejects all eight, while upstream alone accepts five of them: `com.`, `com.apple.`, `org.chromium.Chromium`, `.org.chromium.Chromium.` and `org..chromium.Chromium.`. Upstream does reject the profile-text entry (quote and parens) and the empty string. Only one prefix is passed, so the check can live beside `CHROMIUM_RENDEZVOUS_PREFIX`, with a test that the constant passes it and that the wide entries throw.

**A silent-loss trap.** 0.18.0 ignores an option it does not know. `seatbelt({ machServicePrefixes: [...] })` returns a provider with no grant, and the current `sandcastleSupportsGrant` probe (`seatbelt({ machServicePrefixes: [""] })` must throw) returns false on 0.18.0, because nothing throws (`q3-stale-option-and-support-probe-0.18.0.txt`, with 0.14.0 as the contrast). Until the probe and the option name are both replaced, every allowlisted review would stop with the "run `npm run setup`" error. A probe for the native option exists: `seatbelt({ machServices: { lookup: ["*"] } })` throws on 0.18.0 and returns on 0.14.0. With the version pinned in the lockfile, a runtime probe may not be needed at all, and the `--ignore-scripts` consequence of ADR 0012 goes away with `patch-package`.

## 4. Token exposure

Still true. `withAgentEnv` in `dist/index.js` of 0.18.0 is character-for-character the 0.14.0 function: it renders each agent provider env entry as `export KEY='value'; ` and prepends the string to the agent's print command. A fake agent whose env held a made-up canary was run through `sandbox.run` under Seatbelt, and a host `ps -axww` found it in the command line on both versions (`q4-env-in-command-line-0.14.0.txt`, `q4-env-in-command-line-0.18.0.txt`):

```text
/bin/sh -c export FAKE_AGENT_TOKEN='canary-709-not-a-credential-4f9a'; sleep 8; ...
```

The factory's `CLAUDE_CODE_OAUTH_TOKEN` goes through exactly that path (`agent-turns.ts`: `claudeCode(..., { env })`), so `docs/coordinator/claude.md` stays accurate, though its version wording ("Sandcastle 0.14.0 serializes...") needs the new version.

An alternative path exists and was measured, but is not recommended here without a decision: giving the value to `seatbelt({ env })` instead puts it in the sandbox process environment, and the same canary no longer appears in `ps -axww` while the agent still sees it (`q4-provider-env-alternative-0.18.0.txt`). The cost is that every `exec` of that sandbox then holds the token (setup, git reads, the runner's status reads), which today's design avoids: "ordinary exec, setup, checks and baseline providers receive none". Not tested: environment readability through `ps -E` or `KERN_PROCARGS2` for same-user processes, and the real `claudeCode()` agent (the shared `withAgentEnv` code is what matters, and the fake agent exercises it).

## 5. `xcrun_db`

0.14.2 added `xcrun_db: <private tmp>/xcrun_db` and `CLAUDE_CODE_TMPDIR: <private tmp>` to the default sandbox environment (`sandboxEnv` in `seatbelt.js`; a caller's env wins). Matrix, run on this host with `/usr/bin/git` (the xcrun shim) under real Seatbelt, with and without the factory's read-only mount of the host `xcrun_db` (`q5-xcrun-matrix.txt`):

| Sandbox env of the Git call                      | 0.14.0, no mount   | 0.14.0, mount | 0.18.0, no mount       | 0.18.0, mount |
| ------------------------------------------------ | ------------------ | ------------- | ---------------------- | ------------- |
| inherited (default sandbox env)                  | cache-write errors | clean         | **clean**              | clean         |
| `PATH` only replaced (`env PATH=/usr/bin:/bin`)  | cache-write errors | clean         | **clean**              | clean         |
| everything cleared (`env -i PATH=/usr/bin:/bin`) | cache-write errors | clean         | **cache-write errors** | clean         |

"Cache-write errors" is two `couldn't create cache file ... Operation not permitted` lines on stderr, the failure of ADR 0004. The `PATH`-only row ran `git rev-parse --show-toplevel`; the other rows ran `git --version`.

Answer: a Seatbelt run that uses Git through `xcrun` works without the host mount in 0.18.0 as long as the child keeps the sandbox environment, including a replaced `PATH`. A child that clears its whole environment loses `xcrun_db`, falls back to the Darwin temp directory and prints the errors again. ADR 0004 says only "git under a scrubbed `PATH`" and does not establish which; the service that failed is not available here. Keep the mount (no cost beyond one read-only file, nothing writable), and keep `sandcastle-runner-sandbox-mounts.test.mjs`. The mount and the private default do not conflict; the mount applies only to children that lose the variable.

## 6. Other changes after 0.14.0 that touch what the factory uses

From a diff of `dist/sandboxes/seatbelt.js` across 0.14.0, 0.14.1, 0.14.2, 0.15.0, 0.16.0, 0.16.1, 0.17.0 and 0.18.0 (`q6-seatbelt-js-diffs-by-version.txt`); 0.17.0 and 0.18.0 have no `seatbelt.js` changes.

| Version | Change                                                                                                                                | Touches                                                                                                                                                                                                                                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0.14.1  | `registerNativeSandboxShutdown(killAll, dirs)`: on `exit`, `SIGINT` and `SIGTERM` it also deletes the private home and temp directory | Cleanup ([ADR 0008](../adr/0008-native-cleanup.md)). The kill path (`killGroup`, the per-exec watchdog, `close`) is unchanged, so best-effort cleanup stands. Not re-tested for a detached descendant.                                                                                                                                                 |
| 0.14.2  | `xcrun_db` and `CLAUDE_CODE_TMPDIR` defaults; `DEVELOPER_DIR` and `xcode-select -p` decide the read root for the developer directory  | Env, `xcrun_db` mount (question 5). The factory sets its own `CLAUDE_CODE_TMPDIR` in agent env, which wins in the launcher shell.                                                                                                                                                                                                                      |
| 0.15.0  | `machServices`, `network: "none"`; container-engine denies extended to Podman machine directories and `/private/tmp/podman`           | The grant. The wider deny list is a read/exec denial of paths a run does not use.                                                                                                                                                                                                                                                                      |
| 0.16.0  | `fsevents` option (off by default)                                                                                                    | None.                                                                                                                                                                                                                                                                                                                                                  |
| 0.16.1  | A `mktemp` shim in a new private `bin` directory, first on the sandbox `PATH`, readable by the profile                                | `PATH`. The factory prefers the Command Line Tools Git by putting its directory on the host `PATH` before Sandcastle reads it. That still works: `hostPathToolchainFromEnv` is unchanged (`chunk-HSXPRZKG.js` against `chunk-QIE3JQUZ.js` differ only in a line reader and the shutdown helper). The sandbox `PATH` now begins with the private `bin`. |
| 0.18.0  | `package.json`: one new dependency, `@standard-schema/spec`; no engine change (`q6-package-json-0.14.0-vs-0.18.0.txt`)                | Lockfile only.                                                                                                                                                                                                                                                                                                                                         |

Public API (`q6-public-exports-0.14.0-vs-0.18.0.txt`, `q6-api-surface-diff.txt`): nothing removed. The declarations of `createWorktree`, `createSandbox`, `Sandbox`, `Worktree`, `SandboxRunResult`, `SandboxRunOptions`, `SandboxExecOptions`, `CloseResult`, `IterationResult`, `claudeCode`, `codex`, `findClaudeSessionOnHost` and `findCodexSessionOnHost` are identical. Options were added to `claudeCode` (`maxBudgetUsd`, `maxTurns`, `config`, `extraArgs`, a `"manual"` permission mode) and `codex` (`config`, `extraArgs`, effort `"max"`).

One real behavior change in a surface the factory uses (`q6-agent-commands-0.14.0.txt`, `q6-agent-commands-0.18.0.txt`): for the factory's `claudeCode` options the print command is now

```text
claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'sonnet'
```

with the prompt on stdin, where 0.14.0 ended in `-p -`. `codex` commands are unchanged. Whether the installed `claude` CLI reads the prompt from stdin without `-p -` is not shown here (no model was run); the acceptance of #167 and the opt-in probe in `docs/coordinator/provider-acceptance.md` are the place to check it.

Not verified here, and worth a line in #710: a full `npm test` against 0.18.0 (the worktree has no installed dependencies, by design of this spike), and the real model providers.

## Recommendation

**(a) Native grant, patch deleted.** Evidence: the native option produces a profile under which real Chromium starts (question 2), and the one property it lacks, the namespace floor, is a five-line check in `browser-grant.ts` (question 3). Nothing in the six hunks needs to stay in a patch.

- **#710 and #711 should merge as one change.** The 0.14.0 patch fails to apply on 0.18.0, and `postinstall` is `patch-package --error-on-fail`, so a pin to 0.18.0 alone leaves install and CI red. Deleting the patch alone leaves allowlisted reviews on a Sandcastle that ignores `machServicePrefixes` (question 3). Land them in one PR.
- The one PR needs: lockfile pin; delete `coordinator/patches/@ai-hero+sandcastle+0.14.0.patch`, `patch-package` and `postinstall`, and the CI step that runs it (`docs/ci.md`); `browser-grant.ts` to use `machServices` with the factory prefix check; replace `sandcastleSupportsGrant` and its error text, or remove them; rewrite `seatbelt-mach-rules.test.ts` (it expects a `TypeError` mentioning `machServicePrefixes` and skips on `unpatchedSkipReason`), `seatbelt-mach-fixtures.ts`, `browser-review-patch.test.ts`, `browser-review-runner.ts` and the fixtures that pass `machServicePrefixes`; delete `seatbelt-profile-identity.test.ts`; update `docs/coordinator/browser-validation.md`, `sandbox-boundaries.md`, `claude.md` (0.14.0 wording) and ADRs 0002, 0004 and 0008 where they name 0.14.0 as a version fact.
- Keep the host `xcrun_db` mount (question 5) and ADR 0008's acceptance (question 6).
- Real-Seatbelt tests to run in that PR: `browser-startup-seatbelt.test.ts` (it needs only a changed option name), `seatbelt-mach-rules.test.ts`, `check-temp-seatbelt.test.mjs` and the keychain probe (`sandbox-boundaries.md` says to re-run it after a Sandcastle profile change; 0.18.0 changes the profile).

## Where this contradicts ADR 0012

- **"Nothing is filed upstream" and "this mechanism ends at Sandcastle v1".** Upstream had already added `machServices` in 0.15.0, so the ADR's cost ("a 0.14 upgrade must carry the patch forward") was avoidable at 0.15. The ADR's assumption that the option has to be written locally is false for 0.15.0 and later.
- **"Allow after the blanket XPC deny".** Not required, as shown above; the native rule before the deny works.
- **Option shape.** The ADR describes a prefix list and rejects "an option taking arbitrary profile rules". 0.18.0's option is a name list, not arbitrary profile rules, but it takes any name or one-`*` prefix, so the ADR's narrowness property holds only with the factory-side check.
- **"Unpatched Sandcastle ignores an option it does not know."** Still true, and it now bites in the other direction: the retired `machServicePrefixes` is silently ignored on 0.18.0.
- Not contradicted: the decision to put the grant on a review-only scope, the repository-slug allowlist, and the sandbox-wide effect of the grant (the same prefix rule is emitted for every process in the sandbox).

Supersede ADR 0012 in the combined PR rather than editing it in place.
