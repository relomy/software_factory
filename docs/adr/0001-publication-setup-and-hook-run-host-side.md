# Publication setup and pre-push hook run host-side

Status: accepted for the independent run repository workflow (#110); revisit when a Seatbelt profile for publication exists.

## Context

Publishing a run's approved head pushes from a clean checkout in the run repository. The source repository's own pre-push hook runs its tests against that checkout, so its `.factory.json` setup commands (for example `npm ci`) must run first. The checkout holds the approved head, which includes model-authored files such as `package.json`, lockfiles and test code.

`CODING_STANDARDS.md` keeps GitHub reads and writes host-side in the coordinator and keeps GitHub credentials out of the model sandbox. Setup and the hook are the one place where model-authored code runs on the host.

## Decision

- Setup commands come from the repository's `.factory.json` at the recorded factory config commit, not from the model.
- Setup runs host-side, outside Seatbelt, in the publication checkout, with an allowlisted environment: no writer credential and no other operator secret. npm lifecycle scripts are disabled with `npm_config_ignore_scripts=true`. Other package managers are not covered by that variable and need their own switch.
- The pre-push hook runs the repository's tests in that checkout. Those tests are model-authored code and run outside Seatbelt. The push credential reaches the hook only as far as git passes the environment to it.
- A failing setup command or hook blocks publication before any ref is updated.

## Consequences

- A malicious or buggy model change that survives review can run code on the operator's machine during the hook. Review of the approved head is the control.
- Follow-up: run setup and the hook under a Seatbelt profile that limits writes to the checkout, and supply the push credential outside the hook's environment.
