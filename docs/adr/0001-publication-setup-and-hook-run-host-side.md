# Publication setup and pre-push hook run host-side

Status: accepted for the independent run repository workflow (#110); revisit when a Seatbelt profile for publication exists. Partly superseded 2026-11-24 (#437): this repository ships no pre-push hook; see [Superseding decision 2026-11-24 (#437)](#superseding-decision-2026-11-24-437).

## Context

Publishing a run's approved head pushes from a clean checkout in the run repository. The source repository's own pre-push hook runs its tests against that checkout (superseded for this repository, 2026-11-24: it ships none), so its `.factory.json` setup commands (for example `npm ci`) must run first. The checkout holds the approved head, which includes model-authored files such as `package.json`, lockfiles and test code.

`CODING_STANDARDS.md` keeps GitHub reads and writes host-side in the coordinator and keeps GitHub credentials out of the model sandbox. Setup and the hook are the one place where model-authored code runs on the host.

## Decision

- Setup commands come from the repository's `.factory.json` at the recorded factory config commit, not from the model.
- Setup runs host-side, outside Seatbelt, in the publication checkout, with an allowlisted environment: no writer credential and no other operator secret. npm lifecycle scripts are disabled with `npm_config_ignore_scripts=true`. Other package managers are not covered by that variable and need their own switch.
- The pre-push hook runs the repository's tests in that checkout (still true for a target repository that ships one; superseded for this repository, 2026-11-24). Those tests are model-authored code and run outside Seatbelt. The push credential reaches the hook only as far as git passes the environment to it.
- A failing setup command or hook blocks publication before any ref is updated.

## Consequences

- A malicious or buggy model change that survives review can run code on the operator's machine during the hook. Review of the approved head is the control.
- Follow-up: run setup and the hook under a Seatbelt profile that limits writes to the checkout, and supply the push credential outside the hook's environment.

## Superseding decision 2026-11-24 (#437)

This repository ships no pre-push hook. Its husky `pre-push` hook ran the full `npm test` (about 160 s) on every push, and CI runs the same suite on the same host, so every push ran it twice. Typecheck and the documentation-path check moved into pre-commit instead.

- A push to this repository, from the factory's publication or from a human, runs no repository hook. The gate is CI, plus the operator merging only on a green CI check. Branch protection and rulesets are unavailable on this repository's plan (the API returns 403), so the merge rule is the operator's practice, not an enforced setting.
- Setup still runs host-side as above. A target repository that ships a pre-push hook still has it run host-side in the publication checkout, with the rest of this decision unchanged. The text above that says the hook runs the repository's tests is superseded only for this repository.
- The release gate `npm run acceptance:independent` no longer depends on this repository's hook. It supplies a fixture pre-push hook in the approved head's tree and proves that publication honours a target repository's pre-push gate ([run-lifecycle.md](../coordinator/run-lifecycle.md#release-gate)).
- Consequence: a factory publication of this repository is not tested before the push; the run's own checks (the checks phase) and CI cover it, and review of the approved head remains the control named under Consequences.
