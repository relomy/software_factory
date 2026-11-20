# Review dispositions

After triaging and addressing review findings, the orchestrator posts one PR comment covering every finding: mark each as fixed with its commit SHA, or declined with the reason. Verify the published comment; the review round is complete once it is verified. Use a normal PR comment, not a formal approval or request-changes review from the operator account.

A substantive rework after review (new mechanism, workflow or permissions) gets a re-review of the delta before the PR is marked ready; test-only fixes are exempt.
