# Dedicated macOS CI runner provisioning (#94)

Use the [terminal wizard](../scripts/provision-cirunner.sh) from a reviewed,
committed checkout. It prepares the runner, then offers separate gates for
registration, service installation and start. It never changes repository
settings. Keep `CI_SELF_HOSTED_ENABLED` unset until [#98 acceptance](https://github.com/relomy/software_factory/issues/98).

## Service decision and evidence

The live [#89 spec](https://github.com/relomy/software_factory/issues/89) requires
a standard `cirunner` account, credential isolation, separate CI routing/storage
and verified service operation. It does not require a GUI session.
[#94](https://github.com/relomy/software_factory/issues/94) requires handoff of
privileged actions and honest reporting of unperformed verification.

GitHub's default macOS `svc.sh` installs a per-user LaunchAgent. Apple's
[launchd guide](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)
distinguishes login agents from boot-time daemons. GitHub explicitly permits
[custom services](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application),
requiring the `runsvc.sh` entry point. This procedure uses that extension with
a LaunchDaemon, `UserName=cirunner`, and `SessionCreate=true` as in the
[upstream plist](https://github.com/actions/runner/blob/v2.338.2/src/Misc/layoutbin/actions.runner.plist.template).
The plist is root:wheel, mode 644; runner code executes as cirunner. No GUI or
automatic login is needed. FileVault may still require disk unlock after cold boot.
Actual service compatibility remains to verify.

Read-only inspection on 2026-11-11 found the smoke runner using `runsvc.sh` as
an operator-account LaunchAgent. Only safe plist keys were inspected; environment
values were excluded. No factory service appeared in `/Library/LaunchDaemons`.
The protected factory home was inaccessible and was not inspected.
[Current state](current-state.md) and `scripts/create-factory-account.sh` confirm
the dedicated factory account was created without migrating the existing runner.
Its creation therefore needed no separate account login. This procedure mirrors
terminal-based account switching and adds a dedicated boot service for CI.

Local source evidence: wiki attachments `cirunner-next-actions-2026-11-11.md`,
`ci-runner-admin-handoff-2026-11-11.md`, and
`ci-runner-task-graph-and-preflight-2026-11-11.md` under
`~/.agents/wiki/software_factory/attachments/`. Their first-login advice applies
to the LaunchAgent path, not GitHub's custom-service extension. No factory
authentication is copied.

## Operator command after review

The standard account/home already exist. The wizard refuses administrator
membership, an unexpected home or sudo grants. It does not reset passwords,
change sudoers or collect credentials for an agent. Enter any sudo password only
at the local macOS prompt. Required tools are git, node and npm in the service
PATH. Missing tools stop preparation before registration; install them separately
without changing shared Homebrew ownership or copying tool credentials.

Safe preparation downloaded official arm64 runner v2.338.2 into the ignored
`.cirunner-artifacts/` directory. Its release API SHA-256 is pinned below.
From this checkout, after reviewing the scripts and plist:

```sh
./scripts/provision-cirunner.sh .cirunner-artifacts/actions-runner-osx-arm64-2.338.2.tar.gz 25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388
```

Artifacts are not committed. Another checkout must first download the archive:

```sh
mkdir -p .cirunner-artifacts
curl --fail --location --proto '=https' --output .cirunner-artifacts/actions-runner-osx-arm64-2.338.2.tar.gz https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-osx-arm64-2.338.2.tar.gz
```

For another architecture/version use the official [runner release](https://github.com/actions/runner/releases/latest)
and its asset SHA-256 from GitHub, never from a PR. Extraction occurs only as
cirunner after checksum verification, never as root.

The five stages produce:

1. A bundle of the pinned current commit, verified package and helper under
   `/Users/cirunner/ci-provision`. Artifacts transfer via stdin; cirunner never
   needs access to the operator home. HOME/USER/LOGNAME/PATH/TMPDIR are explicitly
   set in an otherwise empty environment. Installation is `~/actions-runner`,
   verification checkout `~/ci-checkout`, temporary state `~/ci-tmp`, logs
   `~/ci-logs`, all under cirunner's home. No service is installed here.
2. Denial checks on disposable operator/factory canaries. No real credentials are
   opened. Common credential paths are checked for presence only. The operator
   must additionally verify no other writer/model state, login Keychain credentials,
   custom credential helpers or privilege grants exist. This is not an exhaustive
   credential audit.
3. `npm run setup`, `npm run format:check`, `npm test` as cirunner. Inspect output
   for real Seatbelt execution. One optional model-free outer probe checks a
   baseline-readable canary's denial and actual nested `sandbox-exec`. Its result
   is persisted; retries do not repeat/tune it. No profile is adopted. Failure
   selects account isolation alone; success establishes compatibility only.
4. Optional separate GitHub registration. Obtain a one-hour token via repository
   Settings > Actions > Runners > New self-hosted runner. Enter it directly at
   `config.sh`'s terminal prompt, never in chat, shell arguments/history, `.env`,
   or gh login. The wizard captures no token. The runner's own scoped registration
   state is required and differs from a writer credential. Name/label is
   `software-factory-ci`; default `self-hosted`/`macOS` labels remain. No `factory`
   label or smoke-runner change. Do not accept replacement prompts. Existing
   registration is preserved for local identity verification.
5. Optional plist installation, then separate start using `launchctl bootstrap
system`. Installing the plist makes it eligible to start at next boot even
   when immediate start is declined. Install only after registration/review.
   Never also run `svc.sh install`, which creates a second listener.

Preparation can be repeated for the same digest/revision. Mismatched or interrupted
extraction and changed checkouts stop for inspection; they are never deleted or
reset automatically. Existing service plists must match and retain root ownership
and mode. Starting an already loaded service reports a bootstrap error; inspect
status rather than creating another listener.

## Pending verification and rollback

No wizard stage, registration, privileged write, service start, account suite or
account probe has been performed by the implementation agent. Script and plist
validation does not establish those acceptance criteria.

After authorized start, inspect state locally, verify listener ownership is
cirunner and the separate GitHub runner is online/Idle. Do not publish raw
launchctl output/environment. Reboot and verify online status without cirunner
login. Exercise an actual runner update/restart with no second listener.
`svc.sh status` manages the default LaunchAgent; this custom daemon uses:

```sh
sudo launchctl print system/com.relomy.software-factory-ci
```

For rollback first restore hosted routing per [operations](ci-runner.md), then
unload only this service and remove its plist to prevent boot-time restart:

```sh
sudo launchctl bootout system/com.relomy.software-factory-ci
sudo rm /Library/LaunchDaemons/com.relomy.software-factory-ci.plist
```

Do not delete the account, model runner or unrelated directories. Deregistration
is a separate deliberate action in repository settings.

#98 still needs real Actions routing, fork exclusion/revision binding, required
checks, hosted Ubuntu, supersession, closure/merge cancellation with child
termination, independent main CI and interrupted checkout/temp cleanup. Use
CI-owned disposable fixtures; record pass/fail without secrets/private host IDs.
No outer profile is adopted unless real Actions, cancellation, service restart
and runner updates pass under confinement. Account isolation alone is acceptable;
no open-ended outer-policy tuning is authorized.
