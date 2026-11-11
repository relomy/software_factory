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
4. Optional separate GitHub registration, entirely in Terminal. The operator's
   existing `gh` authentication on github.com needs repository administration
   access; authenticate separately as the operator if necessary. The helper calls
   `gh api --hostname github.com --method POST repos/relomy/software_factory/actions/runners/registration-token`
   with captured output, validates the one-hour token response, and pipes only
   that short-lived token to the clean cirunner helper's stdin. Do not run that
   API command separately: its raw output contains the token. No persistent gh
   credential is copied, and no token is placed in command arguments, terminal
   output, history, `.env`, or a temporary file. Child output/errors are captured
   and replaced with generic errors. Run without shell tracing or stdin/session
   recording, including sudo input logging; privileged monitoring is outside this
   procedure's secrecy boundary.

   Registration bypasses the upstream token prompt using `--unattended` and
   `ACTIONS_RUNNER_INPUT_TOKEN`, set only inside the clean cirunner child after
   reading stdin. Verified against pinned [v2.338.2 CommandSettings](https://github.com/actions/runner/blob/v2.338.2/src/Runner.Listener/CommandSettings.cs):
   it consumes/removes `ACTIONS_RUNNER_INPUT_*` variables and masks secret args;
   [Constants](https://github.com/actions/runner/blob/v2.338.2/src/Runner.Common/Constants.cs)
   marks `token` secret. The checksum-verified archive's `config.sh` sources
   `env.sh`, whose explicit persisted-variable list excludes this token. No claim
   about interactive prompt echo is needed. No `--replace` is used.

   For new and existing registrations, local `.runner` must match the repository,
   name `software-factory-ci` and `_work`; its numeric ID must resolve through
   the operator's authenticated repository runner API to the same name, macOS,
   offline/not busy state and exactly `self-hosted`, `macOS`, `ARM64`, and
   `software-factory-ci` labels. Wrong, deleted, malformed or unverifiable state
   stops before service installation/start; existing state is preserved.

5. Optional plist installation, then separate start using `launchctl bootstrap
system`. Installing the plist makes it eligible to start at next boot even
   when immediate start is declined. Install only after registration/review.
   Never also run `svc.sh install`, which creates a second listener.

Preparation can be repeated for the same digest/revision. Mismatched or interrupted
extraction and changed checkouts stop for inspection; they are never deleted or
reset automatically. Existing service plists must match and retain root ownership
and mode. Starting an already loaded service reports a bootstrap error; inspect
status rather than creating another listener.

Identity is checked again immediately before installation and start. These API
snapshots cannot prove the saved runner credential still works or prevent a
concurrent GitHub label/registration change. Keep the service stopped while
provisioning; online/busy runners are rejected. Live connection and ownership
checks after operator start remain required. Failed registration may leave
partial state; inspect it locally, without publishing runner diagnostics.

If registration completed but verification failed, keep the service stopped.
After reviewing the corrected committed checkout, refresh sudo authorization and
run `node scripts/cirunner-registration.mjs --verify` from it. This reads the
existing identity and GitHub record without issuing a token or registering a
runner. Do not replace or delete a registration to clear a verification error.
The full wizard pins its verification checkout to the original revision and
will stop if run from a different commit; preserve that checkout for inspection.

### Resume after registration without preparing again

From a clean, reviewed checkout containing the resume implementation, run:

```sh
./scripts/provision-cirunner.sh --resume-service 098ba3f74bd7e6ee4b093edd963dca4fbf8429ab
```

That argument is the expected **existing prepared checkout** revision, not the
revision of the wizard. Check it against the original preparation record before
running. The command never resets, updates or replaces `/Users/cirunner/ci-checkout`,
copies another runner package, requests a registration token or registers again.
It requires the existing account/home and registration; mismatches stop the flow.

The operator sees three stages: authorize account checks, recollect fresh checks,
and install/start. Recollection runs `npm run setup`, `npm run format:check`, and
the entire suite as cirunner with the same files as `npm test`, using TAP so skips
are machine checked:

```sh
node --test --test-reporter=tap coordinator/*.test.mjs scripts/*.test.mjs
node --test --test-reporter=tap coordinator/check-temp-seatbelt.test.mjs coordinator/sandbox-hooks-seatbelt.test.mjs
```

Both targeted tests must run and pass. Any failed command, missing summary, skip,
todo, cancellation, dirty checkout or revision mismatch prevents installation.
The revision and clean status are checked before and after checks and immediately
before installation/start. Old or absent evidence never grants permission: every
resume invocation recollects it. Output is displayed and retained, alongside
revision-bound `evidence.json`, in a new owner-only
`/Users/cirunner/ci-logs/service-resume-*` directory. Failed attempts retain their
logs and `passed: false`; inspect locally rather than publishing raw logs.

The corrected registration verifier reads the existing identity (including the
runner's UTF-8 BOM) and requires the live offline/idle record before proceeding.
The reviewed helper is streamed as cirunner without replacing the prepared
checkout/helper. Separate confirmations authorize plist installation and service
start. Declining installation writes no plist; declining start after installation
still leaves a boot-eligible daemon. Existing plist symlink, owner, mode and content
checks are retained and repeated before start. Automatic routing stays gated by
#98. Live service, reboot and Actions acceptance remain operator work.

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
