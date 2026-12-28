# Mutation gate

Mutation checks whether tests detect deliberate changes to submitted production
code. It supplements formatting, lint, typechecking and runtime tests. None of
those gates is replaced. Mutation testing is an explicit local command and a
manually dispatched workflow, not a commit hook and not an automatic PR gate: whole
files are mutated, and runtimes (see below) are too long for every PR.

## Reproduce a run

After the usual `npm run setup`, stage production changes **and their tests**:

```sh
npm run mutation:staged
```

The command prints the report directory under `$TMPDIR`. To retain reports at a
chosen location, pass `-- --output /absolute/path/outside/repository`. The directory
must be empty. Reports never belong in the source repository.

To reproduce a dispatched run, use the assessed commit and comparison base from `summary.json`:

```sh
npm run mutation:diff -- --base BASE_SHA --head HEAD_SHA --comparison merge-base
```

`--budget-minutes N` (whole minutes, default 30) sets the run budget.

The `merge-base` comparison uses `merge-base(base, head)` as the comparison base, the
semantics of a PR diff (not GitHub's synthetic merge commit); `direct` compares base
to head, as a main-push before/after check would. Both inputs are resolved to commit
IDs before reading files. A missing or invalid commit fails with a Git diagnostic;
it never silently widens the selection. Diff mode needs full history; local shallow
repositories fail with `--unshallow` guidance rather than guessing a merge base, and
the workflow fetches full history. The selector never fetches or changes source refs.

Paths mode runs a baseline on existing code, module by module, with no diff:

```sh
npm run mutation:paths -- coordinator/writer-session.ts [more files...]
```

It snapshots HEAD exactly as diff mode does (`--head COMMIT` may name another commit)
and then runs the same install, baseline, coverage, policy, reports and
`--budget-minutes`. The named files, not a diff, are the targets. Paths are relative
to the working directory (absolute paths inside the repository work too) and must
each pass the eligibility and exclusion rules below. Nothing is dropped silently: one
error names every path that is a glob (`*?[]{}`), outside the repository, ineligible,
missing at HEAD or not a regular file at HEAD. Directories are ineligible; name files.
Duplicates are merged. Uncommitted edits are not read. `--base` and `--comparison`
are rejected, since no comparison exists. `summary.json` and `summary.md` record
`mode: "paths"`, the normalized `paths`, and `comparisonBase: null` (`none`). The
manual workflow's `paths` input (space- or newline-separated) selects this mode
instead of `base`; giving both fails.

Staged mode compares HEAD to the Git index. It reads every staged blob by object
ID, including staged tests, configuration and lockfiles. Partial staging is
preserved. Unstaged and untracked files are not copied. The snapshot digest records
the ordered paths, modes and blob IDs; staged runs also record HEAD. Reproduction
of a staged run requires the same index contents, not merely the same HEAD. The
index is checked again after selection to detect concurrent staging.

## Targets and tests

Only added/modified `.mjs` and `.ts` production files under `coordinator/` and `scripts/`
are mutation targets. Git's NUL-delimited paths are passed as arguments, never
expanded by a shell. Rename detection is disabled: a rename selects its added
destination; a deletion has no executable destination and is excluded. Stryker's
glob metacharacters in selected paths are escaped, and its resulting target set is
checked against the selection.

Excluded targets:

- Test and spec files, TypeScript declarations, `test`, `tests`, `__tests__`, fixtures and
  `test-support`: test machinery must remain an independent detector.
- `scripts/mutation-node-runner.ts`, `scripts/mutation-node-preload.ts` and
  `scripts/mutation-node-reporter.ts`: the Stryker test-runner plugin. They run only
  inside test runs, as test machinery, and are excluded by exact path (no glob).
  `scripts/mutation.ts` itself remains a target, and so does its split folder
  `scripts/mutation/` (`scripts/mutation/snapshot.ts`, `scripts/mutation/report.ts` and
  `scripts/mutation/run.ts` so far); its selection, policy, scoring and run logic is
  covered by direct unit tests: for snapshot selection
  `scripts/mutation-snapshot-selection.test.ts`, `scripts/mutation-snapshot-paths.test.ts`
  and `scripts/mutation-snapshot-entries.test.ts`, for report scoring
  `scripts/mutation-report-scoring.test.ts` and `scripts/mutation-report-baseline.test.ts`,
  and for run configuration and process control `scripts/mutation-run.test.ts`.
- `diagnostics`: operator probes are not the submitted runtime product.
- `generated`, `dist`, `build`, `coverage`, `reports`, `node_modules`: derived
  output and third-party code should be changed through their sources.
- Other extensions: this gate instruments the repository's ESM JavaScript;
  shell scripts, documents and configuration retain their existing checks.

These exclusions affect mutation targets only. All tracked files remain in the
snapshot. Tests are the top-level `*.test.mjs` and `*.test.ts` files in
`coordinator/` and `scripts/`: the runner finds all of them itself, including the
mutation tool's own, which `test:unit` leaves out ([below](#where-the-tools-tests-run)).
First the gate runs a clean `npm run test:unit` baseline. A failed, empty or unrecognized test summary stops
mutation testing with a baseline diagnostic. Lint and formatting never evaluate
mutants.

Stryker core and API are pinned to `10.1.1`. Stryker's TAP adapter was rejected:
its preload intercepts the synthetic SIGTERM used by an existing CLI test and
hangs the baseline. `scripts/mutation-node-runner.ts` is a small Stryker test
runner plugin over Node's native test runner instead. It runs every test file in
its own `node --test` process, reads actual pass/fail summaries through
`scripts/mutation-node-reporter.ts`, and records coverage per **test file** from
the instrumented baseline (`scripts/mutation-node-preload.ts`; only native test
workers record, so no signal handlers are installed). Each mutant is evaluated
by the covering test files only, fastest first, stopping at the first failing
file. Each run gets its own `HOME`, `TMPDIR` and git identity, built as the unit
runner builds them; `HOME` and `TMPDIR` in the account's home directory when the
caller's `TMPDIR` is under `/tmp`, which the writer-key guard rejects. Each
native run is its own process group; disposing the runner kills the whole group.
If Stryker SIGKILLs the runner, test processes notice the dead runner (about
every half second) and exit themselves, so a cancelled or timed-out run does not
leave mutant tests burning CPU. A test stuck in a synchronous loop cannot run
that check; only group disposal covers that case. Relationships are never
inferred from import names. A run with zero tests, cancelled tests, a signal or
inconsistent exit code/summary is an infrastructure error, not a kill. Coverage
cannot observe production code executed only in a separately spawned process:
such mutations may be uncovered and fail the gate. Add direct unit coverage or
investigate that limit; do not count subprocess execution as a kill without
evidence.

## Where the tool's tests run

The tool's own tests travel with the tool: the files named in `MUTATION_TOOL_TESTS` (`scripts/unit-test-files.ts`, the nine `scripts/mutation*.test.*` files, 51 tests, about 6 s) are not part of `npm test`, `npm run test:unit` or every CI run. `npm run test:mutation-tool` runs them through `scripts/run-unit-tests.ts`. The tool is used on demand and changes rarely, and the general suite should not pay for it on every run. This is a named exception, not a slow-test tier: `scripts/hang-bounds.test.ts` and every other test stay in the general suite, and `scripts/unit-test-files.test.ts` fails on a test file that is in neither list or both, or a `scripts/mutation*` test file missing from the tool's list.

They run in two places:

- First in `npm run mutation:staged|diff|paths`, which stop if they fail, before any snapshot, install or budget. The commands do this in `package.json`, not in `scripts/mutation.ts`: `main` in the script is also what the tool's own tests call, and its `evaluate` and `worker` subcommands run inside a snapshot, so a self-test there would recurse or run twice. `mutation.yml` runs those commands, so a dispatched run gets the same check, and its run budget does not include it.
- In the `ci.yml` job, as one step, when the change touches `scripts/mutation*`, `scripts/test-support/mutation-*` (the fixtures), a root Stryker configuration file or an `@stryker-mutator/*` entry in `pnpm-lock.yaml` or `coordinator/pnpm-lock.yaml`. Stryker's own configuration is built in `scripts/mutation/run.ts`, so it is covered by the first pattern. `scripts/ci-mutation-tool-trigger.ts` decides: it compares the entries' lines (importer, package and snapshot, with their dependency lines) at the merge-base and at the head, so an unrelated lockfile change does not trigger the step. A base that cannot be compared runs the tests.

The baseline above runs `test:unit`, which no longer includes the tool's tests, so they still cover the tool's own mutants through the runner, but their own pass or fail is proved by `test:mutation-tool`.

## Policy and reports

The gate requires **at least 80% killed / all generated mutants**. Every generated
mutant stays in the denominator, including uncovered and invalid mutants. A
selection that generates no mutants fails closed rather than claiming test
coverage. A selection with no eligible production files succeeds explicitly as
`no-targets`; documentation/test-only changes produce that same report in CI.

Outcomes remain separate:

| Outcome              | Treatment                                                |
| -------------------- | -------------------------------------------------------- |
| Killed               | A test failed; contributes to the kill numerator.        |
| Survived             | Covering tests passed; lowers score.                     |
| NoCoverage           | No test-file coverage was recorded; lowers score.        |
| CompileError         | Invalid mutant; lowers score and always fails.           |
| Timeout              | Lowers score and always fails; never credited as a kill. |
| RuntimeError/unknown | Infrastructure outcome; lowers score and always fails.   |

The runner distinguishes a failed test from a crashed process with no failed
tests. Runner failures, dependency-install failures, incomplete runs and budget
exhaustion fail the gate. Stryker's console score can count timeouts differently;
**`summary.json` is the authoritative policy score**.

CI publishes `summary.md` in the job summary and uploads `summary.json`, the full
Stryker `mutations.json` (including source, locations and replacements), baseline
and mutation logs, and install logs. Summaries include the assessed commit,
comparison base, snapshot digest, selected files, outcome counts and the first 20
surviving/uncovered mutations. The JSON report contains all mutations.

## Storage, platform and runtime

Each run exports tracked blobs into an independent disposable Git repository
under `$TMPDIR`, installs that snapshot's pnpm lockfiles frozen with lifecycle scripts disabled (the host needs the pinned pnpm, see [the pnpm pin](../coordinator/README.md#the-pnpm-pin)),
and mutates only that disposable repository. Stryker's in-place option refers to
this temporary snapshot; it never instruments the source repository. The source
working files, index and refs are only read. Dependencies are independently
installed rather than symlinked from the source repository. Tracked symlinks, backslash filenames and
submodules are rejected explicitly rather than allowing snapshot paths to escape.
This is storage isolation, not a security boundary for untrusted tests.

The workflow is manual and separate from `ci.yml`, and runs on a GitHub-hosted
`ubuntu-latest` runner (350-minute job limit). Node 24 is used in CI. Seatbelt tests only run
where macOS and Seatbelt are available, which is the macOS job of `ci.yml` and a
developer Mac, not this workflow; Linux skips remain visible in baseline
logs. Windows is unsupported because process-group cleanup uses POSIX signals.

The run budget defaults to thirty minutes (`--budget-minutes`, or the workflow's
`budget-minutes` input) and includes snapshot setup, installs, the clean baseline and
mutations. The clean baseline and the instrumented coverage
run each have a ten-minute ceiling within the overall budget. A mutant's allowance is 1.5 times
the covering tests' baseline duration plus five seconds. Concurrency is half the
available cores, at most four, so that tests that spawn their own processes are not
starved (`concurrency` and `budgetMinutes` are recorded in `summary.json`). The
deadline and cancellation kill the active command's process group and remove
disposable storage. Detached descendants can escape process groups; this is the same
best-effort cleanup limit as other repository checks.

Mutating the tool itself (`scripts/mutation.ts` and its split folder `scripts/mutation/`:
`snapshot.ts`, `report.ts` and `run.ts`, named by exact path) was measured once after
the rename to `.ts`, at four workers on a 12-core macOS host (2026-12-02): 710 mutants,
89.9% killed (638 killed, 55 survived, 17 uncovered, none invalid, timed out or
infrastructure) in about 10.4 minutes, with a 92 s clean baseline. Per file:
`scripts/mutation.ts` 146 mutants, 80.8%; `scripts/mutation/snapshot.ts` 291, 94.2%;
`scripts/mutation/report.ts` 176, 93.2%; `scripts/mutation/run.ts` 97, 84.5%. This
replaces the 617 mutants, 89.5% and 10.5 minutes measured on the unsplit file. The
run also proves that the child processes, which spawn the file by path
(`scripts/mutation.ts evaluate` and `worker`), work under Node type stripping. It uses
fast in-process unit tests (`scripts/mutation-orchestration.test.ts`,
`scripts/mutation-run.test.ts`, `scripts/mutation-snapshot-selection.test.ts`,
`scripts/mutation-snapshot-paths.test.ts`, `scripts/mutation-snapshot-entries.test.ts`,
`scripts/mutation-report-scoring.test.ts`, `scripts/mutation-report-baseline.test.ts`,
`scripts/hang-bounds.test.ts`). Hanging mutants must fail an assertion
quickly in those tests; a hang that ends as a timeout or cancelled test is never a
kill and fails the gate.

Measured on a 12-core macOS host (2026-11-18), with the credential module
and `coordinator/result-shape.ts` changed: 177 mutants, 86.4% killed, 0 timeouts.
Clean `test:unit` baseline about 60 s, instrumented coverage run about 60 s; the
whole run took 15.2 min with two workers and 10.3 min with four. Running every
covering test file per mutant without stopping at the first failure was roughly six
times slower and could not finish. Budget roughly 3.5 s per mutant plus about three
minutes of fixed cost: the thirty-minute budget fits on the order of 450 mutants
(a few hundred lines of changed production code). Mutating files that the slowest
tests cover, such as `scripts/mutation.ts` (covered by Stryker-in-Stryker tests),
costs much more per mutant.

Large diffs may exceed the budget and fail (status `error`). No mutant sampling,
silent truncation, empty-index success, or repository-wide fallback is used. Reduce the
submitted production scope or raise the budget; a partial result is not passing
evidence.

### Why it is not an automatic PR gate

An estimate over the 40 most recent first-parent commits on main (2026-11-11 to
2026-11-18) counted exact default-Stryker mutants per target file and applied the
measured per-mutant cost above (central 2.8 s at four workers, plus about three
minutes fixed):

- 25% of commits touch no production targets; the rest mutate whole files.
- Median about 33 minutes; 53% of commits (21 of 40) would exceed the 30-minute
  budget. Optimistic and pessimistic per-mutant costs give 25% and 53% over budget.
- The 30-minute budget fits roughly 460 to 1800 mutants. Large files alone exceed it:
  `engine.ts` about 1700 mutants (before its split; `phase-execution.ts`, `run-flow.ts`, `check-correction.ts`, `invalid-result-ending.ts` and `review-publication.ts` now hold part of them, not re-measured), `sandcastle-runner.ts` about 1450 (before its split, as `.mjs`), `readiness.mjs`
  about 1000, `cli.ts` about 700.
- Per-mutant cost is the dominant uncertainty (a threefold spread); medium-low
  confidence on minutes, high on mutant counts.

A job of that length on the single shared runner would delay every other check, so it
runs on demand.
