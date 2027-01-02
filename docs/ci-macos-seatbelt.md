# macOS Seatbelt job

The `seatbelt` job in `macos-seatbelt.yml` runs the whole unit suite (`npm run test:unit`) on a hosted macOS runner, because the Seatbelt tests, including the browser Seatbelt tests when browser tooling is present, need macOS and run only there. Hosted Linux skips them. The job:

- selects the Command Line Tools first (`sudo xcode-select -s /Library/Developer/CommandLineTools`), because the tests resolve git through them (`resolveCommandLineToolsGit`) and a different `xcode-select` target makes that check skip or fail. The hosted image selects Xcode and has Xcode's git, so the job also runs `xcrun --kill-cache` and sets `DEVELOPER_DIR` to the Command Line Tools for the whole job. The Seatbelt sandbox cannot read Xcode, so a git that a test puts on the sandbox's `PATH` must find its own files inside the Command Line Tools ([how the unit runner links it](TESTING.md#unit-runner)).
- installs `gnu-sed` with Homebrew, which the hosted image lacks, so the [GNU sed](coordinator/sandbox-boundaries.md#gnu-sed) Seatbelt test runs instead of skipping;
- installs the pnpm pin with `pnpm/action-setup`, then Node 24 and both projects, as the `test` job does;
- sets `FACTORY_LIST_SKIPS=1`, which makes the test reporter print one `skipped: <file> — <test>: <reason>` line per skipped test before the totals line (`scripts/test-summary-reporter.ts`; a skip with no reason prints `no reason given`) and one `ran: <file>: <count>` line per file with executed tests. `testWithSeatbelt` skips with the reason `not macOS` or `sandbox-exec unavailable`; node attributes such a skip to `coordinator/test-capabilities.ts`, not the calling test file. The reporter reads the flag only when it is exactly `1`;
- tees the test output to `seatbelt-test.log`, then runs the gate step (below).

The job earns its place only while it executes the Seatbelt tests, and its last step enforces that (#907's gate). The step `Fail unless the Seatbelt tests executed` reads `seatbelt-test.log` and fails the job when:

- any `skipped:` line names a file whose path does not contain `browser`. The expected skips are the browser tests, which need [provisioned browser tooling](coordinator/browser-validation.md#provisioning) that CI does not have. Any other skip, in particular a `testWithSeatbelt` skip or the Command Line Tools git check, means the job no longer proves Seatbelt;
- a non-browser test file that mentions `testWithSeatbelt`, `sandboxExecAvailable` or `SeatbeltSkipReason`, or is named `*seatbelt*.test.*`, has no `ran:` line, so nothing in it executed. No such file at all also fails.

A failing gate is a report, not a retry: read the printed lines.

## Advisory, not gating

`CI` (`ci.yml`, Linux) and the title and body check (`pr-text.yml`) are the merge gate. The macOS Seatbelt workflow is advisory and does not run on pull requests: it runs nightly (`17 7 * * *`) and by manual dispatch only, not on pushes, with a 30-minute job limit. It is not a required check, because hosted macOS arm64 capacity is limited: runs were not acquired, or queued for 27 minutes, on 2026-12-16, and a pull request check that may never start is noise. A Seatbelt regression therefore surfaces after the merge, on main, within a day (the next nightly run) instead of within minutes. The test step sets `FACTORY_UNIT_SUITE_TIMEOUT_MS=1200000` (20 minutes), because the hosted macOS runner sometimes exceeds the runner's 450-second default for a small host ([unit runner](TESTING.md#unit-runner)). GitHub emails the workflow's last actor, or the owner for a scheduled run, when a scheduled run fails.

Review rule (#1115): after two weeks or 20 macOS runs (nightly and manual dispatch; there are no pull request or push runs), whichever comes first, count infrastructure failures (not acquired, queued longer than 15 minutes, timed out, cancelled) apart from test failures. If infrastructure failures exceed about 1 in 10 runs, reconsider keeping the job.

The browser Seatbelt tests run under `npm test` on a developer Mac with browser tooling provisioned, not in CI.
