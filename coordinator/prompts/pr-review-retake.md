The fix commits changed files that the page is built from. Take the screenshots again at the current head, then compare them with each problem that was fixed:

{{confirmedFindings}}

Take them from a fresh server started from this worktree, as before, for the same states and widths. Save them as PNG files in `{{screenshotDirectory}}`, under exactly these names, and nothing else may stand in for one of them:

{{screenshotNames}}

Open each new image and look at it. For each numbered problem above, say whether it is still visible.

Change nothing in the repository: no edit, no commit. Do not push.

When you are done, give exactly one `<factory-result>` block holding JSON, and nothing after it, with one outcome for each numbered problem above:

<factory-result>{"result":"fixed","outcomes":[{"number":1,"status":"fixed","reason":null,"commit":null},{"number":2,"status":"unresolved","reason":"What is still visible, and in which screenshot.","commit":null}]}</factory-result>

`status` is `fixed` when the problem is gone in the new screenshots and `unresolved` when it is still visible; an unresolved outcome needs a `reason`. A problem that screenshots cannot show is `fixed`: this turn judges only what can be seen. `commit` is always `null`.
