# CI

## Automatic CI

The CI workflow checks formatting, Oxlint and repo-relative Markdown paths on pull requests and pushes to `main`. Docs-only pull requests run the full `test` job, including the documentation-path check and issue-reference check.

**Rule: new CI checks are steps in the existing `ci.yml` job, not new jobs.** Hosted runners bill each job rounded up to a minute, so a 10-second job should not cost one.

The first step after checkout and `setup-node` in the `test` job checks issue references in the pull request body (`scripts/pr-issue-references.mjs`). It needs only Node, not installed dependencies, so a bad body fails in about a second instead of after the format, lint and test steps. It runs on `pull_request` events (`if: always()`). Because later steps have the default `success()` condition, a failing body check skips the format, lint and test steps; fix the body and re-run the job. It fetches the pull request's current body from the REST API, not from the event payload, so editing the body and re-running the job checks the new text. The job's `permissions` are `contents`, `issues` and `pull-requests`, all `read`: the step reads the body and looks up each referenced issue. It checks `#N` references only; the `GH-N` form is not checked.

One accepted gap:

- `ci.yml` has no `edited` trigger, so a body-only edit is checked at the next push or a manual re-run of the job.

CI runs lint, the scripts typecheck (`npm run typecheck`), the documentation-path check and `npm run test:unit` as steps in the existing job. Locally, `npm test` runs those same checks. There is no pre-push hook (#437): CI runs the full suite and is the gate for a push to this repository, from the factory or a human, and the operator merges only on a green CI check (decided 2026-11-24; branch protection is unavailable on this repository's plan). Run the tests for what you touched before pushing, and `npm test` when unsure. `npm run acceptance` runs formatting, `npm test` and independent acceptance. Independent acceptance also verifies, in a disposable repository, that publication honours a pre-push hook it supplies in the approved tree.

The unit runner keeps dot progress and reports failures to stderr with the test name and file as they occur. The default per-test timeout is 90 seconds. The incident baseline took 71 seconds overall, with a slowest passing test of 12.9 seconds, and file barriers may legitimately wait 60 seconds. Explicit test timeouts still apply, including 120-second budgets in the activity process tests. After five minutes the supervisor lists the files still running, kills the test process group and any detached descendant groups it can identify, and fails the run.

`scripts/docs-paths.mjs` runs in `npm test` and the existing CI `test` job. It scans tracked Markdown for relative links and backticked repo paths, including fenced code, reports missing paths as `file:line: missing path <p>`, and supports the `docs-paths: ignore-next-line` HTML comment for intentional examples. Tokens containing `<`, `{`, `}`, `$` or `…` are treated as placeholders; globs must match tracked files.

Pre-commit uses `lint-staged` (`lint-staged.config.mts`) to format staged files and then check staged JavaScript/TypeScript with the ratchet. The staged file list scopes oxlint and its diagnostics to those files, so grandfathered files pass edits while new violations fail. Formatting finishes before lint on each code batch; other file types are only formatted. Partially staged files are checked with their unstaged changes hidden. The hook then compares the staged Allowance and tracked paths with HEAD, including on Allowance-only changes. Two project-wide checks run once, after formatting, when a file they cover is staged: the scripts typecheck (`tsc --noEmit -p tsconfig.scripts.json`, when any `.ts`, `.mts`, `.cts` or `.tsx` file is staged) and the documentation-path check (`node scripts/docs-paths.mjs`, when any `.md` file is staged). They read the working tree, not the staged snapshot; CI checks the commit. Full-tree lint remains in CI, including import-graph coverage beyond the staged selection. Small commits target a pre-commit time under three seconds; large formatting batches can take longer. If it drifts past that, the remedy is `tsc --incremental`, not dropping the check.

Husky generates a `pre-push` shim in its untracked generated directory on every `npm run setup` (it lists every hook name), but the shim runs only a tracked `pre-push` file in the husky directory, which no longer exists. In a checkout that held the old hook the shim is inert, and the pull that deleted the tracked file is the whole cleanup (`scripts/husky-hooks.test.ts` covers it).

`scripts/test-inventory.ts` is an on-demand proof, not part of `npm test`, hooks or CI (its own tests run in `test:unit`): `node scripts/test-inventory.ts --base origin/main <old and new test paths>` compares the tests that run at the base ref with those in the working tree. It uses full test names plus outcome, so moves and `.mjs` to `.ts` renames pass and a dropped, renamed, skipped or todo test, or a removed duplicate, is reported. The base runs in a throwaway worktree; each lockfile (root and `coordinator/`) that is unchanged shares the caller's `node_modules`, and one that changed gets `npm ci --ignore-scripts` in the throwaway worktree. Exit status is 1 on any difference, 2 on a usage or run error.

### Move proof

`test-inventory` proves a move with an ordered, two-sided comparison of explicitly paired files. It replaces the earlier multiset check of added lines.

**Pairs.** `--pair <base path>=<head path>` compares the base file at the base ref with the head file in the working tree, token by token and in order: nothing may be added without a source token and nothing removed without a destination token. A reordered, deleted, duplicated or branch-moved statement, a dropped `export`, a changed side-effect import and edited string, template or regular-expression text (`"a  b"` versus `"a b"`) are all reported. Only whitespace outside literals is ignored, and line terminators follow JavaScript (CRLF reads as LF; U+2028 and U+2029 are kept in literals). After a `/` that may start a regular expression (following `)`, `]`, `}`, `++` or `--`), whitespace to the end of the line counts, so a slash read as division that was a regular expression can only produce a difference there. A line break also counts where ECMAScript restricts it (after `return`, `throw`, `break`, `continue`, `yield` or `async`, and before a postfix-looking `++`/`--`). Line breaks around TypeScript-only keywords (`type`, `declare`, `abstract`, `namespace`) are not modelled, so a head that adds or removes one there can pass; review a `.ts` head for that until a type-strip step covers it.

**Selecting what moved.** `--symbol <name>` and `--test <title>` after a `--pair` select the top-level declarations or `test(` calls of the base file that moved, so one base file pairs with several head files in one invocation. A top-level `for` loop that wraps tests, such as one over providers, is selected by the title as written in the source: `--test '${provider}: resolves the alias'` selects the loop. Moved statements are compared with the whole head file.

**Selecting a block of a function.** `--block "<function>: <first> .. <last>"` after a `--pair` selects statements inside a top-level function of the base file, for a seam that extracts a block (an admission, a validation) from a long function such as `executeRun`. The block is the run of body statements from the one that starts with `<first>` to the one that starts with `<last>`; both are source text, compared as tokens (whitespace is ignored), and each must match exactly one statement of the body (lengthen it otherwise). Without `..` the block is the one statement. A statement is matched at the top of the function body only, unless the selection names a nested list (below). **Inside a `try`.** `--block "<function> > try: <first> .. <last>"` selects the run from the statements directly inside the body of the function's one `try` statement (`runTask`, whose body is one `try`/`catch`/`finally`, is the case it exists for); `<first>` and `<last>` must each match exactly one statement of that list, and a function with no `try` or with more than one is an error, as is any other path. **Inside a `finally`.** `--block "<function> > finally: <first> .. <last>"` selects the same way from the body of that `try` statement's `finally` clause (the cleanup of `runTask`); a `try` without a `finally` clause is an error. The frame is then the `try` statement without the selected clauses, so the `try` body and `catch` clause must be unchanged, and a `try` block and a `finally` block of one function may be selected together. The head function holds the moved statements as before; in the source function the `try` statement stands in the function's body as its frame, the tokens outside the nested list (`try {`, the closing brace, the `catch` and `finally` clauses), which must be unchanged, and the nested list is compared with the head's: the block's place holds exactly one statement that calls the extracted function, and every other statement of the list is unchanged. A call site that returns is accepted only where the block's last statement returned, and `return await callee(...)` only where the original awaited, because the `finally` clause must still run after the result; a call site that returns where the block did not, or that drops the `await`, is `[block without call site]`. Blocks from the same function body and from its `try` may be selected together; a nested block may not lie in a run that selects its whole `try`. Everything else here (renames, the head function's wrapper, `--strip-types`, one head file for several pairs) applies unchanged. A block pair may not also carry `--symbol` or `--test`, and no pair of the same base file may select the block's function by `--symbol`. Example: `--pair <base path>=<head path> --block "executeRun: let reviewPullRequest; .. if (options.reviewPullRequest !== undefined)" --strip-types`.

`--rename <from>=<to>` after the pair declares a substitution the extraction makes: the block reads `<to>` where the source function read `<from>` (for example `--rename options.values=values` when the block's input became a parameter). Each occurrence in the block is replaced before the comparison, and every rename applied is listed as `[applied rename]` with its count and counts as one advisory, so a move with renames ends in `PASS (N advisory)`, never a bare `PASS`. Two renames may not share a `<to>`, and a `<to>` may not be another rename's `<from>`. A rename is narrow so it cannot hide a change: `<to>` must not already occur in the block as a name (it would alias two names), an undotted `<from>` matches names only, never a property after `.`, an object-literal key or a method name (`--rename pull=pr` leaves `options.pull` and `{ pull: x }` alone); a shorthand property `{ pull }` is a name on both sides (a `<to>` equal to it collides) and is rewritten keeping its key, `{ pull: pr }`, and a dotted `<from>` matches a whole member-expression path from its start (`options.values` also matches in `options.values.length`, never in `other.options.values`). A rename that matches nothing is an error, and it needs a `--block` on the same pair.

For a block the proof is statement by statement, and a difference fails with or without `--strip-types` (the pair's type-strip advisories do not apply to a block, which would otherwise pass a dropped or changed statement as `PASS (N advisory)`). The block's statements must all appear in the head function, in order and unchanged except for the declared renames: a changed, dropped, reordered or inserted statement is a difference and names its lines. The head function may add only its signature, a destructuring of one of its own parameters (`const { a, b: c, d = 0 } = options;`, defaults only literals) before the block, and a final `return` after it that holds nothing but names: `return;`, `return name;`, `return { a, b: c };` or `return [a, b];`. The signature is listed whole as `[added extraction code]`, but a default in its parameter list (`x = 0`, `{ a = null } = {}`) may only be a literal: a call, a name, a member, a regular expression, a template with expressions or a tagged template there fails. The other wrapper statements are listed as `[added extraction code]` too; a call, an expression, an `await`, a spread or any other final statement fails. Any other added statement, in the head function or at the top level of the head file, fails. The source function is compared with the base function minus the block: the block's place holds exactly one statement that calls the extracted function (listed as `[added call site]`), every other statement and the function's own signature are unchanged, and a function with no such statement fails as `[block without call site]`. A statement outside `<first> .. <last>` that also left the function fails even when the head file holds it: widen the anchors. Imports are compared as for any pair, and `!` and `satisfies` erased by the strip are listed as advisories as usual.

**One head file for several pairs.** A head file may hold whole functions (a `--symbol` pair) and functions extracted from a block (a `--block` pair) of the same base file, in any pair order. A pair does not report as added what another pair of the same head file claims: the head statements that declare its symbols, hold its test titles, or are the function holding its blocks. A statement no pair claims is still `[added]` and fails, and a statement two pairs claim is refused (`claimed by pairs 1 and 2`).

**The remainder.** For each base file with a selection, the base file minus the union of every statement its pairs selected is compared with the file at the same path in the working tree, when it still exists (a deleted file compares with nothing). A changed call site, a deleted call or function, a changed usage string or a deleted import there is a difference. Every base test title must then appear in exactly one head file, the remaining base file counting as one; a title in no head file, or in more than one, is reported.

**Tolerated and listed.** An added `export` modifier, added imports, a comment attached to an added import, and an import whose relative path changed but reaches the same target (resolved against each file's directory; also when the target is the base side of a whole-file `--pair` whose head is the new target, as for `./a.mjs` to `./a.ts`). Where a base file's imports are compared with the head (a whole-file pair or a remainder), an import is also tolerated as removed when none of its bindings is still used in the head, or when its side-effect import appears in another head file of the same base. The first runtime request for each shared module target must keep its relative order (`import order edit`), including when a declaration is added or declarations are combined. In a selected move, a new import of a used top-level binding from the base file must name that binding and point to the head file that holds its declaration. A binding added to a kept import is listed (`added import binding`). An added import binding that shadows a name the base side uses but neither imports nor declares at top level, such as `import { console } from "./fake-console.mjs"` over a use of the global `console`, fails (`import shadows a name the base uses`). That check has no list of globals: it flags any used name (other than a property name) that the base neither imports nor declares at top level, so a local variable of the same name is flagged too. Everything else fails: an import that points a name at a different module (`import specifier edit`), one that changes what is bound (`import binding edit`, such as `import a` to `import { a }` or `{ a }` to `{ a as b }`), a removed import still in use, a removed side-effect import, and a changed comment on a kept import. Usage-string edits and string edits are listed with their old and new text.

**Scope and output.** A pair of production files needs no test path: the inventory is skipped when no test file is in scope, and no base worktree is created. A proof whose sides differ by more than 2000 token edits reports `not lined up` instead of listing differences; at most 40 differences are listed per block. `--pure-move` without `--pair` is the same comparison with all scoped files at base as one side and all scoped files at head as the other; head files take the place where their code starts in the base, since statement order across modules is not observable. The same pairing decides which base file each head file continues for the import-order checks: its code if it has any, else the rename Git detects, else the same path. A pairing that these leave open fails with a finding that says an explicit `--pair` resolves it (`ambiguous pairing`, `merged files`): a head file with imports, no origin and at least two import targets in common with a base file; a head file whose code starts in more than one base file when none has its path; a head file whose code comes from more than one base file. A head file with no origin that shares fewer than two import targets with every base file is treated as new and is not checked for import order.

**Type strip (optional).** `--strip-types` strips the types of every `.ts` base and head file (`module.stripTypeScriptTypes` in strip mode, experimental, called only from `stripTypes` in `scripts/test-inventory-type-strip.ts`) before the proof, so a typed extraction can be compared with its untyped `.mjs` original, or a typed `.ts` file with a changed `.ts` file, both sides as stripped code: generic arguments, annotations, `as` and `import type` disappear. The stripper leaves whitespace where types were, which the comparison already ignores. A file it cannot strip, base or head (an enum, a parameter property: `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`), is a `type strip error`, listed apart from any diff and failing the run, and its pair is not compared, so there is no empty-diff pass. A difference made only of comments cannot change behaviour: it is listed as `[comment]`, tolerated and not counted, so a new module's header comment adds no advisory (a `#!` hashbang line is not a comment here: changing or removing it stays a runtime difference) (a difference that mixes a comment with code keeps the runtime-difference label, and without the flag a comment edit still fails the move). What still differs after stripping is advisory: it is listed as `runtime difference: ...` under "advisory, not a gate" and does not fail the run (the unaligned, strip-error and lost-test checks still do), and the final line then reads `RESULT: PASS (N advisory)` instead of plain `RESULT: PASS`. `!` and `satisfies` erase without a trace and can hide a weaker static contract, so each is listed with its source line as `erased non-null assertion` or `erased satisfies`. Without the flag a `.ts` file is compared as written, and every difference fails. The remainder of a base file whose head is not `.ts` stays a hard gate. The flag works with `--pair` and with `--pure-move`.

**Limits.** The files are lexed, not parsed, and top-level statements are found by their `;` or closing `}`, so run the proof on formatted code. A move that cannot be a pure move (a new signature, a call site, Prettier rewrapping) shows its differences and needs diff review instead. The type-strip pre-step is the only transformation of the head text; see below.

Oxlint is pinned in the lockfile; see the [ratchet rollout procedure](ratchet-rollout.md). `npm run lint` runs oxlint once with `--format json` and hands every diagnostic to the ratchet (`scripts/ratchet-cli.ts`), which prints each failing diagnostic as `file:line:column: rule: message`. Warnings count exactly like errors, so the gate keeps `--deny-warnings` semantics. Every rule is ratcheted uniformly: a diagnostic passes only when the checked-in allowance `scripts/ratchet-allowance.json` has an entry for its file and rule, so a rule with no entries is an ordinary lint error and graduating a rule needs no config change. The Allowance holds `typescript-only` entries for existing JavaScript and `eslint(max-lines)` entries for long files (`max-lines: 300` in `.oxlintrc.json`, blank and comment lines counted, tests included). The `eslint(max-lines)` entry is an exemption, not a ceiling: a listed file fails when its line count grew past the same file at the merge-base, following renames, and a violating file with no base content fails too (see [Count rules](ratchet-rollout.md#count-rules)). The ratchet is TypeScript run by Node's native type stripping (erasable syntax only) and typechecked, with every other `scripts/**/*.ts`, by `tsc --noEmit` (`tsconfig.scripts.json`). Regenerate the allowance with `node scripts/ratchet-cli.ts --init`. Local oxlint checks compare Allowance growth at the merge-base with `RATCHET_BASE_REF` (default `origin/main`). A repository with no remote compares against its starting commit. The local TypeScript rule compares against HEAD. CI fetches full history and checks the committed candidate against the pull request base SHA or the default branch tip before the push. If the merge-base cannot be found, lint fails closed with a one-line message naming the base ref: fetch history (`git fetch --unshallow origin`) or set `RATCHET_BASE_REF`. The root config declares the Node and ES built-in globals (`env`: `node` and `builtin`) and enables `eslint/no-undef`, so an undefined identifier fails lint. It also enables JavaScript correctness, suspicious and performance checks, syntax-only TypeScript checks, import cycles and duplicate imports, Node rules, the `oxc` plugin, and `eslint/no-fallthrough`, `eslint/no-throw-literal`, `eslint/prefer-promise-reject-errors`, `eslint/eqeqeq` (ignoring null comparisons), `oxc/no-map-spread`, and `eslint/prefer-object-spread`. Type-aware linting remains deferred until a TypeScript project needs it. Scoped inline exceptions explain intentional sequential operations, Git test-environment side effects, CommonJS preloading, credential-error redaction and cleanup failures that must override a successful result; there are no file-wide or repo-wide disables.

Shared lint, typecheck and prettier settings come from `ts-standard` (`github:relomy/ts-standard#v0.3.0`, pinned by the lockfile; upgrades are manual tag bumps with matching exact peer versions). `.oxlintrc.json` extends `node_modules/ts-standard/oxlintrc.json` and repeats `plugins` and `env` (extends does not inherit them reliably). It keeps `eslint/max-lines` and the five typed `no-unsafe-*` rules (with the `**/*.ts` override) literally, because the ratchet reads only that raw file. `prettier.config.mts` extends the shared prettier config and overrides `trailingComma` to `es5`; `tsconfig.scripts.json` extends the shared tsconfig.

`tsconfig.scripts.json` sets `allowJs: true` and `checkJs: false`, so a `.ts` file importing a `.mjs` module sees its inferred signatures instead of failing with TS7016. The `include` globs still name only `.ts` files and `noEmit` is in force; the `.mjs` files join the program only when a `.ts` file imports them, are not themselves checked, and infer `any` for unannotated parameters. Oxlint and the tracked-JavaScript list use their own inputs. `scripts/test-support/allowjs-consumer-probe.ts` is the checked consumer probe: it calls a `.mjs` export wrongly under `@ts-expect-error`, so `npm run typecheck` fails if `allowJs` is removed (TS7016) or the export's type is lost (TS2578, unused directive). Cost at 2026-11-22 (`tsc --noEmit -p tsconfig.scripts.json --extendedDiagnostics`, TypeScript 7.0.2, three runs each): 229 files and about 65.8 MB before, the same with `allowJs` and no importer, 231 files (the probe plus `pr-issue-references.mjs`) and about 66.0 MB with the probe, and 260 files and about 70.6 MB with a temporary `.ts` importing `coordinator/engine.ts`. `npm run typecheck` took about 0.18 s wall time with the probe. Re-measure when the first typed seam imports a large `.mjs` module.

## Unit-test time budgets

The unit tests assume a busy shared host: the Mac that runs CI also runs agents' `npm test` runs and the factory, and its load average has reached 33 during CI. Spawning `npm` there took 1.2 to 3 s per call against about 0.3 s idle, so a fixed wall-clock bound of a few seconds fails a correct test. Budget policy, owned by `hangBounds` in `scripts/hang-bounds.ts`:

- **Ordinary run (`npm test`, CI):** a bound on one awaited call is 50 s and a test using bounded calls has an 80 s timeout, both below the 90 s default per-test timeout so a real hang still fails an assertion. There is no latch: one slow call is one failure, not a cascade of "an earlier call hung" failures. A command that a test expects to finish gets a 30 s deadline.
- **Mutation run (`MUTATION_COVERAGE_DIRECTORY` set, which `scripts/mutation-node-runner.mjs` does for every native test process):** 2 s per call (6 s for `runMutation`) and 8 s per test, so a mutant that hangs the subject fails an assertion before Stryker's own timeout, which is never credited as a kill. After the first hang every later call fails at once, so a hung mutant costs one bound.

Use `hangBounds` for any test file that is a mutation subject and spawns `npm` or other processes; do not hard-code a short bound. `scripts/hang-bounds.test.ts` proves the policy with a stub `npm` that starts in 2.5 s, which the mutation-run bound rejects and the ordinary bound accepts. Other fixed budgets are still load-sensitive and untouched here: the 90 s and 120 s timeouts in the seatbelt and `scripts/mutation.test.mjs` tests, the 15 s assertion in `coordinator/setup-seatbelt.test.mjs`, and the 1000 ms `/bin/ps` timeout in `listProcessTable` (`scripts/run-unit-tests.mjs`).

## Runner selection

`ci.yml` picks its runner from the repository variable `CI_RUNNER_MODE`.

| `CI_RUNNER_MODE`              | Runner                                                                                     | Seatbelt tests |
| ----------------------------- | ------------------------------------------------------------------------------------------ | -------------- |
| unset, or any value but below | GitHub-hosted `ubuntu-latest`                                                              | skip           |
| `self-hosted`                 | Mac runner `software-factory-ci` (labels `self-hosted, macOS, ARM64, software-factory-ci`) | run            |

Switch to the Mac: `gh variable set CI_RUNNER_MODE --body self-hosted`.
Fall back to hosted: `gh variable delete CI_RUNNER_MODE`.

- The Mac runs as the shared `cirunner` account, which is not a security boundary. Run trusted code only.
- One runner serves every workflow, so CI queues behind other jobs.
- Copy `runs-on` from `ci.yml` or use self-hosted labels; a hard-coded `ubuntu-latest` bypasses the switch and `scripts/workflow-runner.test.mjs` fails it.
- A run keeps the runner label it was queued with. After a switch, cancel runs queued before it.

### Precondition: fork code must not reach the Mac

Nothing in the workflows stops a fork PR from running on the Mac. The protection is repository settings: the repository is private and fork PR workflows are disabled (`run_workflows_from_fork_pull_requests: false`). If either changes, for example the repository goes public, set `CI_RUNNER_MODE` to `hosted` or delete it first.

## Pipelines in workflow steps

A `run:` step without an explicit `shell:` runs as `bash -e`, without `pipefail`: in `cmd | tee log`, a failing `cmd` leaves the step green. Any pipeline whose command's exit status matters must preserve it, either with `shell: bash` (which adds `-o pipefail`; set it under `defaults.run` for the whole workflow) or by handling the status explicitly (for example `"${PIPESTATUS[0]}"`). `|| true` is only for output that is genuinely optional.

## Workflows on the Mac runner

All four run on `software-factory-ci` as the `cirunner` account. Read the workflow file for the current pins, inputs and gates; this section states what each one proves and where its trust ends.

### Trusted manual product CI

Workflow: `.github/workflows/manual-product-ci.yml`. Dispatch **Trusted manual product CI** on `main` (the job refuses other refs). It checks out the product revision pinned as a literal SHA in the workflow, then runs the checks in a temporary workspace through `scripts/prepare-product-ci.sh`. It does not update `/Users/cirunner/ci-checkout`.

- Change the pin only through review.
- The product revision and its dependencies run as the persistent runner account. Dispatch only after reviewing that revision; this is not isolation for untrusted PR code.
- A success is product-check evidence. It is not routing or isolation acceptance, and the workflow publishes no PR statuses. The log reports test skips.
- The task deadline (ten minutes, `scripts/task-workspace.mjs`) and cancellation terminate the task's original process group. The workspace is removed only after that group exits; if it stays observable, the job fails and keeps the workspace for operator cleanup.
- Process groups are not a containment boundary: a descendant that starts a new session or group escapes cleanup, and a forced kill of the wrapper can leave processes or workspace state behind.

### Credential probe

Opt-in input `credential_probe` of the manual workflow (default false); `cancellation_hold=true` is a separate input for cancellation and cleanup evidence.

```sh
gh workflow run manual-product-ci.yml --repo relomy/software_factory --ref main -f credential_probe=true -f cancellation_hold=false
```

- Preparation records SHA-256 fingerprints and byte lengths of the transient checkout token and its Basic-auth encoding in a mode-0600 file inside the owned temporary workspace. Only the fingerprints and a random environment marker cross the token-free exec boundary. Normal workspace cleanup removes them.
- Before the product shell runs, the Node probe (`scripts/credential-probe.mjs`) inspects its own and its supervisor's launch environments with `/bin/ps -E -ww`. It requires the expected PID, parent, UID, script path, stable start identity and the marker, and compares fingerprints against every byte window of the output. Missing processes, unreadable environments or invalid proof fail closed. It emits only `supervisor pass/fail` and `product pass/fail` on stdout; either failure stops the product and fails the task. A failure also prints `<role> check failed: <name>` on stderr, where the name is a fixed label (for example `marker` or `token-fingerprint`), never a value. The fingerprint comparison matches any byte window, so a short or common-word token can collide with an unrelated launch variable such as a branch name; real tokens are long enough that this does not happen.
- Scope: the supervisor and Node product launch environment at inspection time, for the exact token and encoding used in preparation. macOS can hide the environment of its protected system shell, so this does not cover direct shell inspection, later descendants, ancestor or runner credential isolation, filesystem secrecy or other encodings. A local fixture pass does not prove a live runner pass.
- Removal plan: after a successful live probe and separate cancellation acceptance, remove the input, capture block, launcher selection, probe module and fixtures in a reviewed PR. Keep the credential scrub and exec boundary.

### Runner smoke

Workflow: `.github/workflows/cirunner-smoke.yml`. It checks that a manually dispatched job reaches the `cirunner` account, creates an isolated marker in the runner temp directory, and stops and reaps one disposable child while removing only its own fixture. A pre-existing fixture is reported and left for inspection. The `wait` mode is for cancellation cleanup; the job has a five-minute timeout.

It does not check out repository code, run project CI or Seatbelt, prove runner isolation, or validate fork routing, required checks or supersession. Passing it is infrastructure evidence only; it does not authorize default-branch self-hosted CI.

Success run:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=success
gh run list --repo relomy/software_factory --workflow cirunner-smoke.yml --limit 1
gh run view RUN_ID --repo relomy/software_factory --log
```

Confirm the job reports account `cirunner`, the marker check passed, the child was stopped and reaped, and the verified fixture was removed (the log prints its path).

Cancellation run:

```sh
gh workflow run cirunner-smoke.yml --repo relomy/software_factory --ref main -f mode=wait
# Wait until the job log reports the disposable child PID, then cancel.
gh run cancel RUN_ID --repo relomy/software_factory
gh run view RUN_ID --repo relomy/software_factory --log
```

A cancelled conclusion alone does not prove cleanup. Confirm the printed child process is gone and, as `cirunner`, the printed fixture path is absent. Run success mode again to check for leftover fixture state. Inspect a remaining fixture without deleting it automatically; remove only state positively identified as disposable smoke state, never a parent directory or a path outside the printed fixture.

## Factory requests

Workflow: `.github/workflows/factory.yml`. Dispatch **Factory dispatch** on `main` or apply the matching request label to an issue or open same-repository pull request. The outcome is visible in Actions ([ADR 0009](adr/0009-github-requests-operations-coordinator-decides.md)). It is transport and display: the coordinator still owns admission, the lease, cleanup, publication and reporting.

```sh
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=implement -f number=123
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=explore -f number=123
gh workflow run factory.yml --repo relomy/software_factory --ref main -f operation=review -f number=45
```

- **Inputs:** `operation` (`implement`, `explore` or `review`) and `number` (a positive integer, validated in shell before anything else): the issue number, or for `review` the pull request number. There are no provider, model or runner inputs.
- **What it runs:** `node coordinator/cli.ts run --issue N`, `explore --issue N` or `review --pr N` against a checkout of `main` with `--runner sandcastle`, Codex, the persistent `--codex-home` (`~/.local/share/software-factory/codex-home`) and a model chosen per operation: `gpt-6.1-terra` for `review`, `gpt-6-luna` for `implement` and `explore`. Provider, runner and auth are constants in the workflow; the model is the only per-operation choice, in the workflow's `case`. The coordinator step decides success or failure. The job summary uses bounded outcome facts and recovery instructions. Detailed diagnostics remain in the coordinator log.
- **Runner and account:** the self-hosted runner `software-factory-mac-mini` (labels `self-hosted, macOS, ARM64, software-factory`), which runs as the operator account and already holds the factory's model auth and canonical state directory. Never the credential-free `software-factory-ci` runner, never GitHub-hosted runners. The job runs only on `refs/heads/main` and only for the repository owner.
- **Trust:** workflow code on the default branch runs with the operator account's full access. This rests on the single trusted writer; reassess it if the repository gains another writer.
- **Token scoping:** only the label consumption step gets the Actions token through `GH_TOKEN`. It uses the job's `issues: write` and `pull-requests: write` permissions for issue and pull request requests. The checkout uses `persist-credentials: false` and the coordinator receives no Actions token. Manual dispatch uses attended writer selection. Label requests use `--unattended --writer-token-file` with the absolute path set in the repository variable `FACTORY_WRITER_TOKEN_FILE`. Set that variable to the path of the private credential file already provisioned on the runner. Missing or invalid credentials cause refusal. Unattended coordinator writes record `explicit-credential`. See the [writer identity rule](coordinator/writer-identity.md).
- **Telemetry (optional):** the repository variable `FACTORY_LANGFUSE_ENV_FILE`, read by the "Run the coordinator" step only, names a private key file. With it unset nothing changes. The file, its modes and the loader are described in [Langfuse observations](coordinator/observations.md#factory-requests).
- **Review:** `review --pr N` is a thin request for the existing PR review path ([README](../coordinator/README.md#review-a-factory-pull-request)). The workflow reads no saved state; the coordinator verifies any factory marker against its saved publication before taking the lease. A repeated Review is a new review, not a refusal.
- **Queueing:** `concurrency: { group: factory, queue: max }` queues requests first-in-first-out instead of replacing a pending one (up to 100 pending runs). The coordinator's lease still decides whether a run may start. Do not add `cancel-in-progress`; it is invalid with `queue: max`.
- **Deadline:** the job timeout is 60 minutes, above the 30-minute deadline the workflow passes to every operation plus cleanup. The coordinator's deadline, not the job timeout, should end runs.
- **Refusals:** label-triggered Review eligibility refusals succeed with an explanation; manual Review refusals and operational failures fail the job. Other requests fail on refusal, for example a retry with no new input. An implementation dispatch routes by saved state just like `agent:implement`; it does not refuse merely because a record exists. Inspect the coordinator step for the specific refusal.
- **Dispatch needs the file on the default branch:** `workflow_dispatch` only triggers a workflow whose file exists on the default branch ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)), and the job refuses other refs.
- **Lint:** actionlint 1.7.12 does not know the `queue` key of `concurrency` and reports it; GitHub documents it ([workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency)). Run `actionlint -ignore 'unexpected key "queue" for "concurrency" section' .github/workflows/factory.yml` until actionlint supports it. The pattern matches only that message; do not widen it.

### Forwarded Dashboard requests

Dashboard can forward `agent:implement` label events to Factory dispatch on
`main`. The dispatch uses `operation=implement`, the issue `number`,
`target_repo=relomy/dk_dashboard` and the GitHub issue event ID in
`label_event_id`. The owner-only dispatch gate still applies. Before consuming
the label, the receiver confirms that the issue is open, the label is present,
and the latest change to that label is the specified addition by the owner.
Stale and duplicate deliveries leave the ticket alone. The central queue and
the normal coordinator lease are shared with other factory requests.

On the runner, provision a dedicated clean checkout of Dashboard on local
`main` with `https://github.com/relomy/dk_dashboard.git` as its sole origin
fetch and push URL. Set `FACTORY_DASHBOARD_CHECKOUT` in Software Factory to its
absolute path. The workflow fetches and fast-forwards it before consuming the
label. Configure the runner with Dashboard's Node toolchain.

Provision a Dashboard-scoped owner credential using the existing
[unattended writer rules](coordinator/writer-identity.md), set
`FACTORY_DASHBOARD_WRITER_TOKEN_FILE` in Software Factory to the absolute path
of that file, and keep the file outside both checkouts. The Dashboard workflow
uses a separate fine-grained owner credential with Actions write access to
Software Factory. GitHub grants that permission at the repository level,
including the original manual dispatch route. Keep it in a Dashboard Actions
secret. The writer credential stays on the runner.

If preparation fails, fix the reported problem and reapply the label. If the
coordinator refuses the run after the label is consumed, inspect its Actions
summary before requesting the work again.

### Request labels

Apply `agent:implement` or `agent:explore` to an issue to request Implement or Explore. The workflow checks the request label because the operator and the writer credential can share an actor. Coordinator writes to `agent:in-progress` never match these requests.

Apply `agent:review` to an open same-repository pull request to request Review. GitHub delivers pull request labels through `pull_request_target`, and issue labels through `issues`. Applying `agent:implement` or `agent:explore` to a pull request starts no factory operation. The Review workflow runs from the default branch, checks out `main`, and passes only the pull request number to the coordinator as event data. The coordinator verifies any factory marker before starting Review. See [GitHub's workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target).

After validation, checkout and setup, the workflow reads the issue or pull request's current labels immediately before calling the coordinator. An absent request label produces a successful no-op. A failed read or removal fails the job before the coordinator starts.

Each consumed label is handled at most once. Reapplying `agent:implement` and
manually dispatching `implement` both route by saved state: first run,
publication recovery, retry, or refusal. Publication recovery keeps its exact
commit guard; an eligible ended run retries from current `main` after archiving
its record. Retry eligibility, the three-run cap and the no-new-input refusal
are described in [run lifecycle](coordinator/run-lifecycle.md#retry). The
Actions summary gives the refusal code and next action. Label repair is a
manual command. Requests that expire in the queue keep their label. To
re-request, remove the label if present and add it again.

Queued jobs use current label presence. Reapplying a label while the first job is still queued collapses into that job. If an earlier job already consumed the label, a still-queued event can consume the reapplied label, and the event for the reapplication then finds it absent.

### Cancellation

Prefer letting the coordinator's deadline end a run. Cancelling from Actions may stop the coordinator before its cleanup finishes: the runner escalates signals within seconds, while the native close can take up to 30 seconds. A cancelled run can leave a stale lease, a `running` record and the `agent:in-progress` label on the issue. Recover locally with the operations in [coordinator/README.md](../coordinator/README.md): `status` to find the record, inspect it, clear the lease if its owner is gone, `abandon` to retire the record, then `repair-activity` to remove the label. Each of those is a deliberate operator action; the workflow never does them.

## Changed production mutation run (manual)

`mutation.yml` is `workflow_dispatch` only. It is not part of `ci.yml`, so PRs and
pushes never queue behind it. Inputs: base ref, head ref (default: the dispatched
ref), comparison mode (`merge-base` or `direct`), explicit `paths` (space- or
newline-separated; give either `paths` or `base`, never both) and a runtime budget in
minutes (default 30). Refs are resolved to commit SHAs before the run, and the report
records them. The job uses the same runner selection as `ci.yml`, so with
`CI_RUNNER_MODE=self-hosted` it occupies the single `software-factory-ci` runner for
its whole duration and blocks normal CI there. Dispatch it off-hours.
`npm run mutation:staged`, `npm run mutation:diff` and `npm run mutation:paths` are the main local routes. See
[mutation testing](mutation-testing.md) for the score policy, selectors, reports,
runtime estimates and platform limits.
