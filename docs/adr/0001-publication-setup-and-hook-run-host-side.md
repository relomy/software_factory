# Publication setup and pre-push hook run host-side

Status: superseded for independent publication by the 2026-11-27 decision below (#474). The 2026-11-24 decision about this repository's own hook still applies (#437). The body below still says setup and the hook run host-side; that is corrected by the [Amendment 2026-12-04 (#739)](#amendment-2026-12-04-739), which quotes the original wording.

## Superseding decision 2026-11-27 (#474)

The host prepares locked private Git inputs with a repository-scoped read grant. Sandcastle runs the recorded setup and the target's configured pre-push hook in Seatbelt on a clean checkout of the approved commit. The validation repository has its own Git objects and refs. Its parent checkout stays free of candidate Sandcastle environment configuration. The prepared dependency input is mounted read-only, and the sandbox receives neither credential. The hook sees setup output and gets the arguments and ref record for the intended single-ref push. A preparation, setup, or hook failure stops publication. In unattended mode, a failed pre-push hook also closes the writer session to further GitHub calls.

After validation succeeds, the host pushes the approved SHA from the independent run repository with pre-push dispatch and submodule recursion disabled. Transport uses the approved commit and the remote expectation observed before validation. A matching lease permits intentional replacement of a divergent branch. An empty lease requires the destination branch to be absent. A Git lease compares object IDs, so an intervening update that returns to the original ID is indistinguishable from an unchanged ref.

Publication setup disables npm lifecycle scripts. The pre-push hook runs with normal npm lifecycle behavior. For a native pre-push hook, validation copies the hooks directory with its regular files, subdirectories, and executable modes. Symlinks and special files block validation. On setup failure, the publisher reports the command and outcome and any safe hint. It retains a bounded, redacted output tail in the private run diagnostics directory, when configured.

## Context

Publishing a run's approved head pushes from a clean checkout in the run repository. The source repository's own pre-push hook runs its tests against that checkout (superseded for this repository, 2026-11-24: it ships none), so its `.factory.json` setup commands (for example `npm ci`) must run first. The checkout holds the approved head, which includes model-authored files such as `package.json`, lockfiles and test code.

`CODING_STANDARDS.md` keeps GitHub reads and writes host-side in the coordinator and keeps GitHub credentials out of the model sandbox. Setup and the hook are the one place where model-authored code runs on the host. (Amended 2026-12-04: they run in Seatbelt, not on the host.)

## Decision

- Setup commands come from the repository's `.factory.json` at the recorded factory config commit, not from the model.
- (Amended 2026-12-04: setup runs in a Seatbelt sandbox; see the amendment.) Setup runs host-side, outside Seatbelt, in the publication checkout, with an allowlisted environment: no writer credential and no other operator secret. npm lifecycle scripts are disabled with `npm_config_ignore_scripts=true`. Other package managers are not covered by that variable and need their own switch.
- The pre-push hook runs the repository's tests in that checkout (still true for a target repository that ships one; superseded for this repository, 2026-11-24). Those tests are model-authored code and run outside Seatbelt (amended 2026-12-04: they run in Seatbelt). The push credential reaches the hook only as far as git passes the environment to it.
- A failing setup command or hook blocks publication before any ref is updated.

## Consequences

- A malicious or buggy model change that survives review can run code on the operator's machine during the hook. Review of the approved head is the control. (Amended 2026-12-04: the code runs in Seatbelt, so the exposure is the sandbox's, not the host's.)
- Follow-up: run setup and the hook under a Seatbelt profile that limits writes to the checkout, and supply the push credential outside the hook's environment. (Done by the 2026-11-27 decision; see the amendment.)

## Superseding decision 2026-11-24 (#437)

This repository ships no pre-push hook. Its husky `pre-push` hook ran the full `npm test` (about 160 s) on every push, and CI runs the same suite on the same host, so every push ran it twice. Typecheck and the documentation-path check moved into pre-commit instead.

- A push to this repository, from the factory's publication or from a human, runs no repository hook. The gate is CI, plus the operator merging only on a green CI check. Branch protection and rulesets are unavailable on this repository's plan (the API returns 403), so the merge rule is the operator's practice, not an enforced setting.
- Setup still runs host-side as above. A target repository that ships a pre-push hook still has it run host-side in the publication checkout, with the rest of this decision unchanged. The text above that says the hook runs the repository's tests is superseded only for this repository.
- The release gate `npm run acceptance:independent` no longer depends on this repository's hook. It supplies a fixture pre-push hook in the approved head's tree and proves that publication honours a target repository's pre-push gate ([run-lifecycle.md](../coordinator/run-lifecycle.md#release-gate)).
- Consequence: a factory publication of this repository is not tested before the push; the run's own checks (the checks phase) and CI cover it, and review of the approved head remains the control named under Consequences.

## Note 2026-12-04 (#735)

pnpm 12.26.0 ignores `npm_config_ignore_scripts` and honours the lower-case `pnpm_config_ignore_scripts`. Publication setup now exports both as `true`, for every source repository whatever its package manager. The validation sandbox also gets a private `XDG_RUNTIME_DIR` inside its temporary root for pnpm's lock files, with `/tmp` still denied ([ADR 0004](0004-tmp-is-mounted-only-on-the-checks-sandbox.md)).

## Amendment 2026-12-04 (#739)

Corrects the Decision and Context above, found while implementing the sandbox runtime-directory ticket. The Superseding decision 2026-11-27 (#474) already moved setup and the hook into Seatbelt, and the code does that, but the body kept the original host-side wording. The original wording, kept for traceability:

- Context: "Setup and the hook are the one place where model-authored code runs on the host."
- Decision: "Setup runs host-side, outside Seatbelt, in the publication checkout, with an allowlisted environment: no writer credential and no other operator secret."
- Decision: "Those tests are model-authored code and run outside Seatbelt."

Now: publication setup runs the recorded setup commands in a disposable Seatbelt validation repository on a clean checkout of the approved commit, as the 2026-11-27 decision says. Only the preparation of locked private Git inputs runs on the host ([ADR 0011](0011-prepare-setup-inputs-on-the-host.md)). The environment allowlist, the setup commands' source and the rule that a failing setup or hook blocks publication are unchanged. Lifecycle scripts are disabled for every package manager through both `npm_config_ignore_scripts` and `pnpm_config_ignore_scripts` (see the 2026-12-04 note above).

## Amendment 2026-12-15 (#149)

The credentialed push never runs the target's hook. The hook runs in the Seatbelt validation repository without the writer credential, and the push uses `--no-verify`. The one remaining push that let git run the native pre-push hook with the credential in its environment was the legacy branch for a saved run without a run repository. `publishBranch` now refuses such a run ("predates independent publication", re-run the task) instead of pushing with `--no-verify`, which would have dropped the hook silently, and the branch is deleted. The refusal is thrown as an error, so the run ends `failed` (the existing row in [run-ends](../coordinator/run-ends.md)). The `fixture` runner has no run repository and therefore cannot publish; tests that need a push to a fixture remote use a test double (`coordinator/direct-push-fixture.ts`).

With no push that dispatches the target's hook, the push observation of that hook (hook proxies, the supervisor and the `pre-push=` metadata) had nothing left to observe and is deleted; the failed push still keeps its redacted stderr tail.

## Amendment 2026-12-24 (#1406)

One credentialed push precedes setup and the hook: at the start of a new implement run, before any model phase, the host pushes the starting commit to `factory/<task id>` (`reserveBranch`, [Branch reservation](../coordinator/run-lifecycle.md#branch-reservation)). It creates the ref before validation runs. It uses `--no-verify`, so no hook runs with the credential in the environment, runs no setup command and adds no commit to GitHub, since the starting commit is already on `main`. The validated push of the approved commit is unchanged, except that the hook now receives the starting commit as the old SHA when the branch is reserved.

## Amendment 2026-12-29 (#1376)

The validation sandbox has a second use: the tracked `commit-msg` hook of the starting commit runs in it, with the recorded setup applied, for the hook gate and the pull request title check ([Hook gate](../coordinator/run-lifecycle.md#hook-gate)). `openValidationSandbox` opens it for both uses. The hook and the setup run in Seatbelt without the writer credential, as publication's do.
