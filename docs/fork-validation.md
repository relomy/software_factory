# Revision-bound CI validation

The required status is **CI validation**. Requiring a job name such as
**Formatting and tests** is insufficient: PR workflows can replace that job with
a successful no-op. No settings are changed by this implementation.

## Routine validation

`ci.yml` retains the PR/main triggers, documentation filters, and GitHub's normal
fork approval path. Its Ubuntu job is only an approval-aware request signal.
Neither its conclusion nor any named job is accepted as validation evidence.

The default-branch `ci-status.yml` workflow receives the completed request via
`workflow_run`. Its selection job checks out `github.workflow_sha`, checks the
source workflow ID/event through the API, finds the current open PR, and binds
execution to its full head SHA. Empty run associations use the commit-to-PR API;
missing or conflicting associations fail closed. Main pushes validate their
own exact head SHA. Source-run outputs, artifacts, caches and scripts are unused.

A separate read-only job checks out that exact SHA and executes formatting and
tests using commands defined in the trusted workflow. The temporary/process
wrapper and formatting installation come from a separate trusted checkout.
The command invokes the Node test runner directly, so replacing the PR's
`npm test` script with a no-op cannot forge validation. No secrets, persisted
checkout credential, or shared Actions cache are supplied to execution.

### Execution attestation

Success means all `coordinator/*.test.mjs` and `scripts/*.test.mjs` at the requested
head ran through the trusted Node test command, against that pristine source
revision and **default-branch dependencies**. It does not certify the honesty or
completeness of PR assertions: PR authors can intentionally change tests, skip
cases or return success. Those committed changes require review. Dependency
changes must also reach the trusted tooling revision before CI validates against
them; a green status does not attest to a PR's proposed dependency graph.

Before any PR code executes, formatting uses an explicit trusted data-only
configuration and ignore file, disables EditorConfig discovery, and installs
only trusted locks with lifecycle scripts disabled. PR JavaScript configs,
plugins, ignore files, package scripts and dependency locks have no execution
authority. Formatting remains a whole-tree check with trusted exclusions.

Immediately before tests, the harness checks HEAD and a pristine index/worktree,
rejects preexisting dependency mountpoints and symlinked test directories, and
enumerates both required test globs. Linux Bubblewrap makes the filesystem,
including source, harness, dependencies and runner command files, read-only.
Only private scratch and the sandbox's device/proc filesystems are writable.
Tests can create temporary fixture repos but cannot rewrite a sibling test,
replace an imported source file, chmod the protection away, or replace the trusted
wrapper. PID/user/mount/network namespaces contain detached descendants; namespace
or mount failures fail validation. This requires working unprivileged Bubblewrap
on the hosted runner and remains subject to live acceptance.

The Mac path now **fails closed** before testing. Nesting Seatbelt denies the
inner sandbox application and would cause the real Seatbelt tests to skip.
Removing protection or accepting those skips would weaken the attestation.
Self-hosted activation therefore additionally requires a supported isolation
mechanism that preserves the full macOS test semantics (for example a fresh
isolated VM with immutable validation inputs). This implementation does not
provide that mechanism. Local `npm test` still runs macOS integration tests
normally; this restriction applies to adversarial CI execution.

The sandbox is an integrity boundary for validation inputs, not a proof that
arbitrary tests cannot execute code. Host administrators, trusted tooling and
kernel/namespace enforcement remain trusted. No untrusted phase runs before
protection is established. Separate hosted result jobs still own status writes.

The isolated result job checks out only trusted code. It rechecks the source
identity, open PR/current head and the exact validated SHA. Only its own
`needs.checks.result == success` can publish success. Failed, skipped, cancelled
or missing execution cannot. Manual routine dispatches publish no required status.

Pending and result writers share a SHA-specific job concurrency group across
both validation workflows. Before finishing, a writer verifies that the latest
`CI validation` status is still its own pending request (identified by run URL).
An older request cannot overwrite a newer result on the same SHA. A changed PR
head requires fresh validation. Whole-workflow cancellation may leave pending;
inspect the linked run and request validation again.

## Explicit hosted fork validation

In self-hosted mode, automatic fork requests and trusted selection are excluded
before job allocation. No required success is published. After the workflows
reach main, an operator can authorize hosted execution for a current fork head:

```sh
gh api repos/relomy/software_factory/pulls/123 --jq .head.sha
gh workflow run fork-validation.yml --repo relomy/software_factory --ref main --field pr=123 --field sha=FULL_HEAD_SHA
```

The web equivalent is **Fork hosted validation > Run workflow**, branch main.
Write access is required. This dispatch is deliberate maintainer authorization;
hosted-mode automatic fork requests still use GitHub's normal approval controls.

The trusted request job rejects invalid inputs, closed/deleted/non-fork PRs and
changed heads. Execution is always Ubuntu, checks out `refs/pull/NUMBER/head`
without persisted credentials, and verifies HEAD against the requested SHA
before running code. Its trusted definition invokes formatting and Node tests
directly. The separate result writer rechecks the current head and pending
request ownership. This validates the PR head, not a synthetic merge; main gets
independent validation after merge.

## Activation boundary and live acceptance

The workflow-run definition must be on the default branch. Hosted billing can
prevent even request/control jobs from starting; there is no code workaround
or automatic fallback. The request, selection, execution and result jobs each
have hosted billing overhead when routed to Ubuntu.

On 2026-11-11 the rulesets and main protection API reads returned HTTP 403
requiring a private-repository plan upgrade. No protection is assumed.
#98 must inspect actual settings and require **CI validation** from GitHub
Actions; absent, pending, failed, stale or skipped evidence must block merging.
Documentation-only filtering still produces no status; resolve the required
check exemption policy before activation.

Dedicated runner labels are routing criteria, not access control. A repository
writer can author an entirely different workflow requesting any accessible
runner, or request write permissions in a same-repository PR workflow. This
implementation does not claim YAML can revoke those GitHub privileges.
Before treating PR authors as adversarial and enabling the Mac, restrict its
runner group to jobs directly defined in
`relomy/software_factory/.github/workflows/ci-status.yml@refs/heads/main`.
If the account/plan cannot enforce workflow restrictions, keep the runner
unavailable to PR workflows and automatic activation off. Required status
source selection alone also cannot authenticate arbitrary same-repository
workflows sharing the GitHub Actions identity; repository writers remain a
GitHub trust boundary. No host or settings mutations are performed here.

Selected-workflow runner restrictions are documented for organization/enterprise
runner groups. Repository-level personal-account registration must not be treated
as equivalent. Availability for this account has not been established; labels
and the activation variable supply no evidence of such enforcement.

#98 must capture live evidence for:

1. Hosted-mode fork approval, exact-head checkout, real failing tests and required
   status; a PR workflow with a forged successful job must still undergo fresh
   trusted validation.
2. Fork exclusion in Mac mode, dedicated labels, activation rejection and
   runner-group enforcement against a PR-authored alternate workflow.
3. Explicit hosted dispatch, stale requests, mid-run head changes, same-SHA
   supersession, failures and cancellation. None may publish false success.
4. Close/update cancellation, offline queue behavior, main validation and actual
   protection settings after #94 provisioning. Billing remains an external
   blocker until hosted jobs can start.

Local regressions execute the selector CLI, GitHub API boundary, deployed
cancellation handler and deployed test commands against fixture repositories.
They establish local behavior, not live Actions routing, approvals or ACLs.

References:
[GitHub workflow events and workflow_run trust](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows),
[runner group workflow restrictions](https://docs.github.com/en/enterprise-cloud@latest/actions/how-tos/manage-runners/self-hosted-runners/manage-access),
[required checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).
