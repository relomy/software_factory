# Testing

This document covers running and writing tests: the test-first rule, the unit runner and unit-test time budgets. How each local check works is in [local-checks.md](local-checks.md).

## Test first

A behaviour change starts red: the new test fails, for the reason the change fixes, before the production code changes. Run it, read the failure, then write the code.

Before adding a test, look for one with the same setup and action, and add the assertion there.

The PR's **Before** evidence is that red run, pasted. If the code came first, restore the red without touching your working tree:

1. `git worktree add --detach <dir> $(git merge-base origin/main HEAD)`, with `<dir>` outside the repository.
2. Copy only the new and changed test files into it, at the same relative paths.
3. Run `npm run setup` in `<dir>`, then run those test files there. A test of a new module fails on the missing import, which is the red for that module.
4. Paste that run, then `git worktree remove --force <dir>` (the copied files and `node_modules` are untracked, so a plain remove refuses).

A wording-only prompt change has no red run, because tests hold what code does with a prompt, not its wording. A replay takes that place as the **Before** evidence; for the review prompts, see [review replay](coordinator/review-replay.md).

The goldens factory_ops reads ([the list](../coordinator/README.md#fixtures-factory_ops-reads)) change only on purpose: the run comments and pull request review comments in `coordinator/fixtures/run-comment/` (`coordinator/run-comment.test.ts`, `coordinator/review-comment-body-golden.test.ts`), the candidate issue and the cut stream in `coordinator/fixtures/written-format/` (`coordinator/explore-candidate-filing.test.ts`, `coordinator/sandcastle-runner-agent-stream.test.ts`). Run `UPDATE_GOLDEN=1 node scripts/run-unit-tests.ts <test-file>` to rewrite one set, then read the diff.

## Unit runner

The unit runner prints failures to stderr as they occur, then one totals line and one `slowest files:` line. With `FACTORY_LIST_FILE_TIMES=1`, as in CI's unit parts, a `file times (<n> CPUs, <m> at once):` line with every file's time replaces the slowest line. The default per-test timeout is 90 seconds. The supervisor kills the suite after five minutes (seven and a half on a host with fewer than four CPUs); `FACTORY_UNIT_SUITE_TIMEOUT_MS` (a positive integer of milliseconds) replaces that limit, and any other value exits 2. Build a child process's environment with `childEnv` (`scripts/test-support/child-env.ts`) so the leftover-process sweep finds it.

The factory's model and review sandboxes grant the same test-running access, and `/bin/ps` cannot run in either because it is setuid. There the runner prints `Leftover-process sweep unavailable in this sandbox; test results are unaffected.` The coordinator's host sweep at the run's end covers leftovers, with its documented misses ([sandbox boundaries](coordinator/sandbox-boundaries.md#repositories-and-sandboxes)).

Run tests through the runner: it isolates `HOME`, `TMPDIR` and the git identity, and keeps fixtures out of `/tmp`, which the writer-token guard rejects, so a bare `node --test` fails those guards. It also sets `CI=true` for the tests, whatever the caller has, as GitHub Actions does: tools change their defaults there (pnpm freezes the lockfile), so such a failure shows up locally, not only in CI. `npm run test:mutation-tool` runs the mutation tool's own tests ([where they run](mutation-testing.md#where-the-tools-tests-run)).

Profile slow files before raising any test or suite timeout.

A test or fixture creates its repositories with `createScratchRepo` and runs git through `git(cwd, ...args)`, both from `scripts/test-support/scratch-git-repo.ts`. The helper spawns git with `gitChildEnv()`, so a fixture that uses it passes `coordinator/git-env-guard.test.ts` with nothing more, and a failed command throws with git's stderr in its message.

A test that needs macOS-only tooling uses `testWithSeatbelt` from `coordinator/test-capabilities.ts`. That includes any test that reaches `resolveCommandLineToolsGit` (`/usr/bin/xcrun`), such as publication validation.

Inject a fake fetch; the runner's fetch guard rejects real network calls.

### The shared runner fixtures

`agentPhaseHarness` (`coordinator/agent-phase-harness.ts`), `runnerOptions` and `runnerRoot` (`coordinator/sandcastle-runner-fakes.ts`), `nativeRunner` (`coordinator/sandcastle-runner-native-fixtures.ts`) and `runnerWith` (`coordinator/sandcastle-runner-fixtures.ts`) run as Claude by default, with the model production uses, `DEFAULT_MODELS` in `coordinator/model-allowlist.ts`. The one option `provider: "claude" | "codex"` selects the provider; it sets `model`, `modelSelection` and the credential (a fake Claude token file, or a Codex home with its auth file), so a test does not assemble them by hand. The harness creates the fake token file and removes it in `cleanup`; no test reads a real credential.

A test whose behaviour depends on the provider runs on both, in a loop over `PROVIDERS` with the provider in the test name: reading the stream or the final result, the result schema, resuming a session, sign-in and environment, the command and its options, and evidence read from the provider's session files. Every other test runs once, on the default; do not run the whole suite twice. A test that is about one provider only names that provider in its title, and passes `provider` when it is not Claude. A test that fails on Claude because production is wrong there is reported with the evidence; it is not moved back to Codex.

The provider's stream lines come from `coordinator/provider-stream-fixtures.ts`, one builder for each event with its source cited beside it. A runner test does not write a stream line by hand.

### The shared fake `gh`

`fakeGh` (`coordinator/gh-fake.ts`) stops after a failed call as the App session does: every later call rejects, unless `toleratedFailure` (`coordinator/writer-failure.ts`) says the session tolerates that failure for the call's `operation` and `activityLabel`. Pass `{ keepsGoingAfterFailure: true }` only for a test about an operator's own `gh` login, or only about the failed call itself, and say why in a comment.

### Spawn counts

The runner counts the processes each test file starts (`scripts/run-unit-tests/spawn-count-preload.ts`) and prints `spawns: <total> from <n> files` after the totals (`scripts/spawn-report.ts`). The count is informational and never changes the exit status. A scheduled job outside this repository parses that line from main's CI output, so a test pins its format. `--no-spawn-count` is the only flag the runner accepts.

CI runs the suite in parts ([the split](ci.md#the-unit-test-split)): `node scripts/unit-test-files.ts general <part> <count>` lists one part, and CI adds a part when a part regularly passes 200 s. With `FACTORY_SPAWN_PART` set to `<part> of <count>`, the runner prints `spawns (part 1 of 2): <total> from <n> files`, so a part's line never matches the one above; `FACTORY_SPAWN_COUNTS_FILE` names the counts file it writes. The `spawn-counts` job (`scripts/combine-spawn-counts.ts`) combines the parts into the one `spawns:` line and the one `spawn-counts` artifact for the whole suite. `npm run test:unit` and `npm test` run the whole suite and print the plain line.

## Unit-test time budgets

When tests run inside a Seatbelt checks sandbox, macOS does not allow them to launch another Seatbelt sandbox. Tests that launch a native sandbox use the capability probe in `coordinator/test-capabilities.ts` and skip when that launch is unavailable. They still run in the macOS CI job ([ci-macos-seatbelt.md](ci-macos-seatbelt.md)), where `FACTORY_LIST_SKIPS=1` lists each skipped test with its reason; the browser Seatbelt tests run by `npm test` on a Mac with browser tooling.

The unit tests assume a heavily loaded shared host: the Mac that runs CI also runs agents' `npm test` runs and the factory, and spawning `npm` there took 1.2 to 3 s per call. A test file that is a mutation subject and spawns `npm` or other processes takes its bounds from `hangBounds` (`scripts/hang-bounds.ts`, which sets the ordinary and the mutation-run policy); do not hard-code a short bound.
