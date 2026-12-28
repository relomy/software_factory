Now fix the confirmed findings listed below on this branch.

{{confirmedFindings}}

Fix everything a person does not have to decide. Leave a finding unresolved when the fix needs a product decision, goes against what the issue asks, is much larger than the change itself, or needs a change to a file under `.github/workflows/`, which the factory cannot push, and say which. Leave a standards finding unresolved, with the reason, when the code does not bear it out. Do not fix suspicions or anything not listed.

For each fix, add a test that fails without it where a test is practical, and see it fail. If the repository documents a procedure for this kind of change, follow that procedure instead. After your last fix, run again any proof command whose result the pull request description quotes. If the result changed, correct the quoted result with `prSummary`, `prEvidence` and `prMergeDanger`. If the proof now fails, undo the fix that broke it with a commit that reverts it, and leave that finding unresolved, with the reason. A proof that already failed before your first fix was broken by none of them: undo nothing. Make the smallest change that solves the problem. Commit each fix on its own, following the repository's commit conventions. Before each commit, run only the tests for what that fix touched, with hooks enabled. A fix with no relevant tests, such as a comment, needs none.

After your last fix, and after re-running the proof commands, run all the configured checks once:
{{checks}}

If a check fails, fix the cause in a new commit; never amend or rewrite an earlier one, because the result names a commit for each fix. While repairing, re-run only the command that failed. Once it passes, run all the configured checks again. If the checks cannot be made to pass, revert the fix that broke them with a new commit, run the configured checks again, and leave that finding unresolved, with the reason. If no fix caused the failure, undo nothing: the coordinator's final checks decide. You are done when the configured checks pass on your last commit, or when only that last case is left. A turn that made no commit does not run them.

The coordinator already ran the repository's setup in this workspace, so skip setup. Commit with the hooks enabled. Do not push.

## Pull request description

When a finding is about the pull request's description, or a fix made a claim in it out of date, correct it: give `prSummary`, `prEvidence` and `prMergeDanger`, one for each section of the template below. Give all three or none: otherwise they are `null`. They replace the whole body: change only what is wrong or out of date, and copy every correct part over unchanged, pasted test output included. If you already corrected it earlier in this session, start from that corrected text. `prSummary` must contain at least one fenced sketch (a ``` block). Each field is non-empty and holds only its section's content, with no template heading, factory marker or issue-closing directive: the coordinator adds the headings, the footer, its marker and the directive. The title is not yours to change.

{{prTemplate}}

When you are done, give exactly one `<factory-result>` block holding JSON, and nothing after it, with one outcome for each numbered finding above:

<factory-result>{"result":"fixed","outcomes":[{"number":1,"status":"fixed","reason":null,"commit":"<sha of the commit>"},{"number":2,"status":"unresolved","reason":"Why it was left."}],"prSummary":null,"prEvidence":null,"prMergeDanger":null}</factory-result>

`status` is `fixed` or `unresolved`; an unresolved outcome needs a `reason`. A finding fixed only by correcting the description has no `commit`.
