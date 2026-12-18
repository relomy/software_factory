List the findings you already wrote above, as the result below. Add nothing new: run no commands and do no further review.

Give exactly one `<factory-result>` block holding JSON, and nothing after it:

<factory-result>{"result":"reviewed","findings":[{"axis":"spec","title":"One line","path":"src/file.ts","line":12,"body":"What triggers it and what goes wrong.","severity":"required","confirmed":true}]}</factory-result>

- `findings` holds one entry for each problem and each suspicion you wrote, and is `[]` when you found nothing. List only what asks for a change, or for a check by the owner; leave out anything your review said needs no change, since it stays in the review text.
- `axis` is `spec` for a failure to do what the issue asks or to behave correctly, and `standards` for a breach of `CODING_STANDARDS.md`.
- `line` is the line number, or `null` when no line applies.
- `severity` is `required` when you wrote that it must change before merging, and `optional` otherwise. A problem only in the pull request's title or description is always `optional`. When the description is wrong because the code is, list the code problem.
- `confirmed` is `true` only when your review reproduced it or traced the whole path. A suspicion you could not confirm is `false`.
- When the change could not be reviewed at all, give `{"result":"blocked","blocker":"why"}` instead.
