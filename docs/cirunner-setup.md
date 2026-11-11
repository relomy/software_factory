# Dedicated macOS CI runner: administrator handoff

This procedure is preparation for #94. No account, runner, service, or Actions
setting has been created by this document. Keep automatic self-hosted PR CI
disabled until the acceptance checks in #98 have passed.

## Administrator: create the account

In System Settings > Users & Groups, choose Add User, authenticate as an
administrator, and create a **Standard** user with account name `cirunner`.
Sign in to that account to initialize its home directory. Do not add it to the
administrator group or copy operator, GitHub writer, or model credentials into
it. See [Apple's account setup instructions](https://support.apple.com/en-gb/guide/mac-help/mh15191/mac).

## Runner registration and service

Registration is a separate human action and must wait for explicit authorization.
When authorized, sign in as `cirunner`, open the repository's Settings > Actions >
Runners > New self-hosted runner, and follow GitHub's macOS download and
configuration instructions in a dedicated directory under that account's home.
Use the CI-only label `software-factory-ci` required by [the workflow](ci-runner.md) and a work
directory under the runner installation. Never attach that label to the existing
smoke runner. Treat the short-lived registration token as a secret; do not put it
in documentation, shell history, or logs. Follow GitHub's
[runner registration](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners)
and [service instructions](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application)
for the installed runner version. Verify the service runs as `cirunner`, starts
again after a restart, and is online in repository settings. The macOS service
can be inspected with `./svc.sh status` from the runner directory; see
[GitHub's monitoring instructions](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/monitor-and-troubleshoot?platform=mac).

## Evidence required before activation

Record results without secrets or private identifiers. Verify standard account
membership and absence of sudo privileges, and test denial using harmless canary
files placed across the operator and model account boundaries. Do not read or
print actual credentials. Confirm the account has no Codex authentication or
GitHub writer credentials. Install the repository's required tools for this
account, then run `npm run setup`, `npm run format:check`, and `npm test` from a
dedicated checkout. Confirm real Seatbelt tests execute rather than skip.

Use separate CI-owned work and temporary directories; verify cleanup after an
interrupted job without touching operator or model directories. A single short,
model-free outer Seatbelt probe may test external canary denial and nested
Seatbelt execution. Stop if it requires more than a small clear profile change;
account isolation alone is acceptable. Any adopted profile must live outside
the checkout and be verified across actual Actions execution, cancellation,
service restart, and runner updates. Complete the remaining #98 Actions and
hosted-routing checks before selecting self-hosted mode.
