# Testing

This document covers running and writing tests: the test-first rule, the unit runner and unit-test time budgets. How each local check works is in [local-checks.md](local-checks.md).

## Test first

A behaviour change starts red: the new test fails, for the reason the change fixes, before the production code changes. Run it, read the failure, then write the code.

The PR's **Before** evidence is that red run, pasted. If the code came first, restore the red: set the production files aside, run the new tests, paste that run, then put the files back.

The `tdd` skill is the procedure.

## Unit runner

The unit runner reports failures to stderr with the test name and file as they occur and ends with one totals line, then one `slowest files:` line naming the five files with the longest wall time (`12.3s <file> · …`), so a suite creeping towards its budget shows which file grew. The default per-test timeout is 90 seconds. The incident baseline took 71 seconds overall, with a slowest passing test of 12.9 seconds, and file barriers may legitimately wait 60 seconds. Explicit test timeouts still apply, including 120-second budgets in the activity process tests. After five minutes (seven and a half on a host with fewer than four CPUs) the supervisor lists every finished file with its duration, slowest first, then the files still running with how long each has been running (`Still running: <file> (212.4s)`), kills the test process group and any detached descendant groups it can identify, and fails the run.

The runner gives every test the same environment on macOS and Linux. `HOME`, `TMPDIR` and a global Git identity (`GIT_CONFIG_GLOBAL`, user `Factory Unit Tests`) are isolated per run, so a test commits without relying on the host account having an identity; a fixture's own repository config still wins. The runner also sets `NODE_COMPILE_CACHE` to `compile-cache` inside that root, so every test and Node subprocess shares one per-run compile cache that is deleted with the root. The isolated root sits under the OS temporary directory when that is not `/tmp` or `/var/tmp` (macOS), and under the account's home directory otherwise (Linux), because the writer-token guard (`coordinator/writer-session.ts`) and the checks sandbox's writable `/tmp` mount both reject fixtures under `/tmp`. The one difference is the git binary: on macOS the runner bypasses the `/usr/bin/git` xcode-select shim, which costs about twice the CPU per spawn and accounts for 92% of the suite's spawns. It resolves the Command Line Tools git once (`xcrun --find git`), puts a symlink to it first on `PATH` and sets `GIT_EXEC_PATH` and `GIT_TEMPLATE_DIR` (git finds hooks, helpers and templates relative to its real path, and a bare symlink failed 32 tests). This is the binary production's sandboxed paths already use (`resolveCommandLineToolsGit` in `coordinator/host-git-tool.ts`). If it cannot be resolved the run fails before any test starts rather than falling back to the shim. Run tests through `scripts/run-unit-tests.mjs`; a bare `node --test` on Linux puts fixtures under `/tmp` and fails those guards. The one named exception to `npm test` running every test file is the mutation tool's own tests, which `npm run test:mutation-tool` runs instead ([where they run](mutation-testing.md#where-the-tools-tests-run)).

The suite is CPU-bound, about 750 CPU-seconds, with no single slow file (the slowest when measured, the unattended writer tests now split across `coordinator/unattended-*.test.ts`, took about a tenth of the one-core time). `node --test` defaults to one fewer file at a time than CPUs, which is 1 on the 2-CPU GitHub-hosted `ubuntu-latest` runner and took 515 seconds there. The runner passes `--test-concurrency` explicitly: two files at a time on a host with fewer than four CPUs (293 and 343 seconds hosted), otherwise node's default. Three to eight files at a time were slower on two CPUs (391 to 455 seconds) and produced a timing flake, so more is not better. Do not raise the test or suite timeouts to hide a slow test; profile the files first.

A test or fixture creates its repositories with `createScratchRepo` and runs git through `git(cwd, ...args)`, both from `scripts/test-support/scratch-git-repo.ts`. The helper spawns git with `gitChildEnv()`, so a fixture that uses it passes `coordinator/git-env-guard.test.ts` with nothing more, and a failed command throws with git's stderr in its message.

A test that needs macOS-only tooling uses `testWithSeatbelt` from `coordinator/test-capabilities.ts`. That includes any test that reaches `resolveCommandLineToolsGit` (`/usr/bin/xcrun`), such as publication validation.

The unit runner preloads a `globalThis.fetch` guard via `NODE_OPTIONS` for both test workers and the Node subprocesses they spawn. Fetches to hosts other than `localhost`, `127.0.0.1` and `[::1]` fail with `Unit tests may not reach the network (<host>). Inject a fake fetch.` The guard applies to `fetch` calls. Raw sockets, `node:http`, `node:https` and network access by `git` or `gh` subprocesses are outside its scope.

## Unit-test time budgets

The factory also runs `npm test` inside its Seatbelt checks sandbox. macOS does not allow nested Seatbelt sandboxes. Tests that launch a native sandbox use the capability probe in `coordinator/test-capabilities.ts` and skip when that launch is unavailable. They still run on the unsandboxed macOS CI host.

The unit tests assume a busy shared host: the Mac that runs CI also runs agents' `npm test` runs and the factory, and its load average has reached 33 during CI. Spawning `npm` there took 1.2 to 3 s per call against about 0.3 s idle, so a fixed wall-clock bound of a few seconds fails a correct test. Budget policy, owned by `hangBounds` in `scripts/hang-bounds.ts`:

- **Ordinary run (`npm test`, CI):** a bound on one awaited call is 50 s and a test using bounded calls has an 80 s timeout, both below the 90 s default per-test timeout so a real hang still fails an assertion. There is no latch: one slow call is one failure, not a cascade of "an earlier call hung" failures. A command that a test expects to finish gets a 30 s deadline.
- **Mutation run (`MUTATION_COVERAGE_DIRECTORY` set, which `scripts/mutation-node-runner.ts` does for every native test process):** 2 s per call (6 s for `runMutation`) and 8 s per test, so a mutant that hangs the subject fails an assertion before Stryker's own timeout, which is never credited as a kill. After the first hang every later call fails at once, so a hung mutant costs one bound.

Use `hangBounds` for any test file that is a mutation subject and spawns `npm` or other processes; do not hard-code a short bound. `scripts/hang-bounds.test.ts` proves the policy with a stub `npm` that starts in 2.5 s, which the mutation-run bound rejects and the ordinary bound accepts. Other fixed budgets are still load-sensitive and untouched here: the 90 s and 120 s timeouts in the seatbelt and `scripts/mutation.test.mjs` tests, the 15 s assertion in `coordinator/setup-seatbelt.test.ts`, and the 1000 ms `/bin/ps` timeout in `listProcessTable` (`scripts/run-unit-tests.mjs`).
