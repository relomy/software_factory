Now fix the confirmed findings listed below on this branch.

{{confirmedFindings}}

Fix everything a person does not have to decide. Leave a finding unresolved when the fix needs a product decision, goes against what the issue asks, is much larger than the change itself, needs a change to a file under `.github/workflows/`, which the factory cannot push, or lies only in the pull request's title or description, which you cannot edit, and say which. Do not fix suspicions or anything not listed.

For each fix, add a test that fails without it where a test is practical, and see it fail. If the repository documents a procedure for this kind of change, follow that procedure instead. After your last fix, run again any proof command whose result the pull request description quotes. If the result changed, the review cannot edit the description. If the proof now fails, undo the fix that broke it with a commit that reverts it, and leave that finding unresolved, with the reason. A proof that already failed before your first fix was broken by none of them: undo nothing. Make the smallest change that solves the problem. Commit each fix on its own, following the repository's commit conventions. Before each commit, run the tests for what you touched, then these configured checks. Done when all pass:
{{checks}}

Do not push.

When you are done, give exactly one `<factory-result>` block holding JSON, and nothing after it, with one outcome for each numbered finding above:

<factory-result>{"result":"fixed","outcomes":[{"number":1,"status":"fixed","reason":null,"commit":"<sha of the commit>"},{"number":2,"status":"unresolved","reason":"Why it was left.","commit":null}]}</factory-result>

`status` is `fixed` or `unresolved`; an unresolved outcome needs a `reason`.
