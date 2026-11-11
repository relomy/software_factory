# Bounded automatic Mac smoke

The automatic workflow is disabled in its selection job and its allowlist is
invalid. Enabling it requires a reviewed change to both, selecting one open
same-repository PR and its exact reviewed head. It produces no CI validation
status and does not change the manual product pin or Linux protected validator.

The default-branch control checks the source workflow and run through the API,
requires exactly one matching association and rechecks the open current PR.
An empty run association uses GitHub's commit-to-PR lookup; a missing or
ambiguous association fails closed. The product job executes the
reviewed code using the manual temporary workspace supervisor and independent
cleanup verifier. A changed head needs a new review. The control has no status
write permission; the product receives a read-only checkout token, scrubbed
before product commands. Trusted PR code and dependencies run on the host.

On 2026-11-11 the operator deferred Linux acceptance for the Mac MVP. The
private repository had one listed collaborator, its owner; same-repository
writers can request accessible runners independently of this workflow. The
exact reviewed SHA and trusted writer population are the scope of this smoke,
not a claim that runner labels enforce workflow access. Reassess if that trust
changes. Runner-group API errors do not establish a requirement for a policy.

For activation, review one open same-repository PR and its exact head, then
review and merge a change replacing the selection job's `if: ${{ false }}`
with an enabled gate and setting the selector's PR number and 40-character SHA.
After that change reaches the default branch, rerun the target PR's CI or push
a reviewed head and update the allowlist through review. A completed CI run
can trigger selection even when hosted jobs fail before their steps, including
for billing. The selector deliberately does not require CI success. Inspect
the source run and selection output: workflow_run associations can be empty;
the commit lookup is a fallback and missing or multiple associations fail
closed. A workflow_run trigger requires the workflow on the default branch,
and its event is associated with the source workflow rather than necessarily
the PR checks UI. A rerun or another completed CI run can trigger another smoke.

Inspect runner assignment and the independent cleanup verifier. After the
bounded run, revert the activation change to restore the false gate and invalid
allowlist, and cancel any additional runs. Runner loss and descendants
escaping the process group remain outside the demonstrated cleanup guarantee.
The smoke is not equivalent to Linux protected validation.
