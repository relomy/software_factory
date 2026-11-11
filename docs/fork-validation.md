# Explicit hosted fork validation

Issue #97 implements the fork path in spec #89. Automatic self-hosted enablement
remains gated pending #98. No account, runner, repository variable, protection or
ruleset was changed by this implementation.

## Operator path

After these workflows reach `main`, obtain the PR's current head SHA and request
the dedicated workflow from `main` (replace the example PR and SHA):

```sh
gh api repos/relomy/software_factory/pulls/123 --jq .head.sha
gh workflow run fork-validation.yml --repo relomy/software_factory --ref main --field pr=123 --field sha=FULL_HEAD_SHA
```

The Actions web equivalent is **Fork hosted validation > Run workflow**, branch
`main`, with the PR number and full current head SHA. This is a deliberate use of
hosted minutes regardless of `CI_RUNNER_MODE`; there is no runner override.
Repository write access is needed to dispatch. Normal hosted-mode PR runs retain
GitHub's approval controls; approve those in the PR's Actions UI when required.
Dispatch is a separate maintainer authorization, not a way for a fork author to
grant approval or change the default mode.

The request job reads the PR through GitHub's API and rejects malformed inputs,
closed PRs, deleted forks, same-repository PRs, and a head that differs from the
requested SHA. It sets `CI validation` pending on that exact SHA, then exposes
only the validated PR number and SHA for checkout. Checkout uses the base
repository's `refs/pull/NUMBER/head` so it needs no private-fork credential; it
verifies HEAD against the requested SHA before executing any fork code. A ref
update during checkout therefore fails safely. The Ubuntu test job
runs whole-tree formatting and the full deterministic test command with the
existing platform skips. It does not validate a synthetic merge: main CI still
checks the actual merged result independently.

The result job rechecks the current PR head before publishing success or failure
on the requested SHA. Failure, timeout, cancellation or skipped tests cannot
produce success. A newer revision needs a fresh request; old success remains on
the old commit only. If GitHub cancels the whole workflow before the result job
can execute, pending remains pending. Inspect the linked run and dispatch again
for the current SHA. Runs supersede other explicit fork runs for the same PR.

Both control jobs check out the workflow's trusted repository revision. Only they
have `statuses: write`; neither installs dependencies nor executes fork scripts.
Fork execution has `contents: read`, no persisted checkout credential, no cache
shared with writers, and no supplied secrets. No fork-controlled text is
interpolated into shell commands. All fork execution uses `ubuntu-latest`.

## Required status and costs

Require the commit status **CI validation**, rather than the automatic job
**Formatting and tests**. The latter is skipped for forks in self-hosted mode;
GitHub treats skipped jobs as successful, so requiring it alone is insufficient.
An absent or pending `CI validation` must block merging. Unrelated CI manual
dispatches never publish this status. The dedicated fork workflow binds it to
the explicitly requested current PR head.

For normal hosted PRs, same-repository PRs and main, the trusted
`ci-status.yml` completion workflow reads GitHub API run/job metadata and
publishes the same status. It verifies the workflow identity, trigger, executed
test job and current PR head; it never downloads artifacts or executes code from
the completed run. When run metadata has no PR association, it queries GitHub's
commit-to-PR associations and rechecks the current head. Missing associations
fail closed (no success). An explicit fork dispatch remains available.

In self-hosted mode automatic fork CI jobs and their status publisher are
excluded before runner allocation; waiting forks consume no hosted test/control
jobs. They show no `CI validation` until requested. Ordinary completed CI runs
add a short hosted status job. Explicit fork validation has hosted request,
test and result jobs, with separate billing rounding. This does not promise
zero hosted costs for routine same-repository self-hosted CI.

On 2026-11-11, read-only queries to both
`repos/relomy/software_factory/rulesets` and
`repos/relomy/software_factory/branches/main/protection` returned HTTP 403,
requiring a plan upgrade for this private repository. Actual required contexts
could not be inspected. No existing protection is assumed. #98 must inspect
the settings with an eligible account/plan and require `CI validation` from
GitHub Actions, removing obsolete contexts that would otherwise block forks.
Without enforceable required checks this workflow provides revision-bound
evidence, not an enforced merge gate. Keep automatic self-hosted activation off.

## Verification and successor handoff

Local tests use the script's public GitHub API boundary with fixture adapters,
without network or models. Red/green slices cover current-head request binding,
invalid and stale requests, fork eligibility, failed/interrupted completion,
routine workflow identity, dispatch exclusion and stale/unassociated results.
`actionlint` validates the three affected workflow files. These checks cannot
establish actual Actions event payloads, permission downgrades or merge rules.

#98 must record controlled live evidence after this change is available on main:

1. In self-hosted mode, open/update a fork PR and confirm no automatic job is
   allocated and required `CI validation` is missing/pending, never successful.
2. Request its exact head; verify Ubuntu routing, read-only fork execution,
   formatting/test logs, and the status's SHA and run link. Exercise a failing
   test and cancellation; neither may report success.
3. Update the PR while validation runs. Confirm the old run cannot validate the
   new head, stale requests fail, and a fresh request is necessary. Try a normal
   CI dispatch and a non-main fork-workflow dispatch; neither validates the PR.
4. In hosted mode, exercise GitHub's fork approval flow and verify the routine
   status publisher's PR association and head SHA. If GitHub omits associations,
   confirm the explicit path supplies validation without accepting unrelated runs.
5. Inspect/configure required checks and verify missing, failed, old and skipped
   results block merges. Check documentation-only path filtering as well: normal
   CI retains its existing filters and emits no status when the whole workflow
   is filtered out. Resolve the repository's required-check exemption policy
   before enabling it; this change does not fabricate a passing test result.
6. Combine with #96's closure/supersession evidence, independent main CI and
   #94's runner isolation evidence before any #98 activation. Explicit fork runs
   always use hosted Ubuntu, including before activation.

References: [workflow triggers and privilege boundaries](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows),
[commit statuses](https://docs.github.com/en/rest/commits/statuses), and
[required checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).
