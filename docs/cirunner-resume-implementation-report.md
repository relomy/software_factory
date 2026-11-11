# Service resume implementation record — 2026-11-11

Base: local `integration/issue-89`, `b66e946bd0955750ea2fd9dd2c344b4c5a4afec4`.
The integration tip was fast-forwarded into the implementation branch; the
integration branch itself was not changed. No push, host provisioning, privileged
execution, service operation or repository settings change was performed.

The implementation adds an explicit terminal resume path. The operator provides
the full original prepared revision; the reviewed current collector is streamed
to cirunner without replacing its checkout, prepared helper or registration.
Historical evidence is neither required nor accepted as installation authority.
Fresh setup, format, full TAP suite and two targeted Seatbelt tests must pass.
Revision/clean-state checks surround collection and precede service actions.
Registration verification uses the integration tip's BOM correction. Plist
ownership, mode, symlink and content checks remain, including checks before start.
Installation and start have separate confirmations. The #98 activation gate stays.

## Development traces

No Terra attempt transcripts were supplied to this implementation agent. This
record describes this attempt only; it does not diagnose the earlier attempts.

TDD first ran `node --test scripts/cirunner-evidence.test.mjs` before the module
existed: it failed with `ERR_MODULE_NOT_FOUND`. The first successful slice then
verified fresh recollection without any prior evidence input. Denial coverage
includes command failure, full/targeted skips, targeted failure, absent/incomplete
summaries, dirty checkout and revision mismatch before or during checks.

A separate red regression exercised the actual streamed-module process boundary:
`node --input-type=module - REVISION` initially exited 0 without running the
collector because its file-only entry-point guard did not recognize stdin. The
test expected exit 1 with an invalid HOME. After correcting that guard, all four
collector regressions passed. This prevents a silent empty success from reaching
the installation stage.

Commands run in the development worktree:

```sh
npm run setup
node --test scripts/cirunner-evidence.test.mjs
npm test
npm run format:check
bash -n scripts/prepare-cirunner.sh scripts/provision-cirunner.sh
plutil -lint scripts/com.relomy.software-factory-ci.plist
shellcheck scripts/provision-cirunner.sh scripts/prepare-cirunner.sh
node --test --test-reporter=tap coordinator/check-temp-seatbelt.test.mjs coordinator/sandbox-hooks-seatbelt.test.mjs
git diff --check
```

Setup, tests, format, Bash parsing, plist lint and whitespace checks passed.
Targeted real Seatbelt: 2 passed, 0 failed, 0 skipped, as the development account,
not cirunner. A full TAP rerun recorded 494 tests, 493 passed, 0 failed, 1 skipped:
the existing Linux-only read-only-validation regression skips on macOS. The
prepared `098ba3f74bd7e6ee4b093edd963dca4fbf8429ab` checkout predates that test.
Resume intentionally rejects any skip rather than exempting platform tests.

Full development TAP is retained locally in
`.cirunner-artifacts/resume-development-full.tap` with its capture script
`.cirunner-artifacts/resume-development-checks.mjs` (ignored artifacts, not commits).
ShellCheck exits 1 on existing library SC1087/SC2329 and probe SC2016 findings.
The wizard library above STAGES was preserved as required by the wizard skill;
these findings are not suppressed or claimed as passing.

## Operator handoff and limits

Use the exact command in [setup](cirunner-setup.md#resume-after-registration-without-preparing-again)
from the clean committed implementation checkout. Expect administrator
authorization, fresh account-local checks with visible test output, then separate
install and start questions. Recollection retains per-command logs and timestamped
revision-bound JSON under cirunner's owner-only service-resume log directory.
Failed attempts retain `passed: false`. No absent old evidence blocks collection.

Actual cirunner collection and service installation/start are deliberately not
performed during development. Successful development tests do not establish
service compatibility or #98 acceptance. Live identity checks are snapshots and
cannot prevent concurrent registration changes. Declining start after installation
leaves a boot-eligible plist. Reboot, listener ownership, online/Idle state,
updates, cancellation and Actions acceptance remain operator verification.
