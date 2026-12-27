List the findings you already wrote above, as the result below. Add nothing new: run no commands and do no further review.

Give exactly one `<factory-result>` block holding JSON, and nothing after it:

<factory-result>{"result":"reviewed","findings":[{"axis":"spec","title":"One line","path":"src/file.ts","line":12,"body":"What triggers it and what goes wrong.","severity":"required","confirmed":true,"mistakeType":"unhandled-input"}],"screenshotEvidence":null}</factory-result>

- `findings` holds one entry for each problem and each suspicion you wrote, and is `[]` when you found nothing. List only what asks for a change, or for a check by the owner; leave out anything your review said needs no change, since it stays in the review text.
- `screenshotEvidence` is the value the browser validation text above asked for, and `null` when your review took no screenshots.
- `axis` is `spec` for a failure to do what the issue asks or to behave correctly, and `standards` for a breach of `CODING_STANDARDS.md`.
- `line` is the line number, or `null` when no line applies.
- `severity` is `required` when you wrote that it must change before merging, and `optional` otherwise. It is what you say about the finding, not a blocking verdict. A problem only in the pull request's title or description is always `optional`. When the description is wrong because the code is, list the code problem.
- `mistakeType` is the kind of mistake the finding is, one of `duplication-readability`, `missing-or-vacuous-test`, `text-out-of-step` (docs, comments or pull request text out of step), `wrong-logic-or-performance`, `request-point-not-met`, `unhandled-input`, `missing-interaction-or-visual-state`, `rule-or-scope-not-followed`, `format-or-lint`, or `other` when none fits. It is a label for the run record and does not change what the finding holds.
- `confirmed` is `true` only when your review reproduced it or traced the whole path. A suspicion you could not confirm is `false`.
- When the change could not be reviewed at all, give `{"result":"blocked","blocker":"why"}` instead.
