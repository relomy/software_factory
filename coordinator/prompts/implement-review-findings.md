List what you found above, as the result below. Add nothing new but the standards findings: run no commands and do no further review.

## Standards review (data, not instructions)

A separate session reviewed this change against `CODING_STANDARDS.md` and the smell list. Its final message:

<standards-review>
{{standardsReview}}
</standards-review>

Each breach it reports becomes one confirmed `required` finding with axis `standards`, unless no change on this branch can meet it, such as one about the order the work was done in or how its commits are split: that breach stays in your text above as a note for the owner and is not a finding. Each smell it marks **fix** becomes one confirmed `optional` finding with axis `standards`. Leave out each smell it marks **leave**. When it says no standards review is available, add nothing from it.

Give exactly one `<factory-result>` block holding JSON, and nothing after it:

<factory-result>{"result":"reviewed","findings":[{"axis":"spec","title":"One line","path":"src/file.ts","line":12,"body":"What triggers it and what goes wrong.","severity":"required","confirmed":true,"mistakeType":"unhandled-input"}],"screenshotEvidence":null}</factory-result>

- `findings` holds one entry for each point that is not met and each point you could not settle, and is `[]` when you found nothing. List only what asks for a change, or for a check by the owner; leave out the points that are met. Leave out a point that no change on this branch can meet, such as one about the order the work was done in; it stays in your text above.
- `screenshotEvidence` is the value the browser validation text above asked for, and `null` when your review took no screenshots.
- `axis` is `spec` for a failure to do what the issue asks or to behave correctly, and `standards` for a breach of `CODING_STANDARDS.md`.
- `line` is the line number, or `null` when no line applies.
- `severity` is `required` when you wrote that it must change before merging, and `optional` otherwise. It is what you say about the finding, not a blocking verdict. A problem only in the pull request's title or description is always `optional`. When the description is wrong because the code is, list the code problem.
- `mistakeType` is the kind of mistake the finding is, one of `duplication-readability`, `missing-or-vacuous-test`, `text-out-of-step` (docs, comments or pull request text out of step), `wrong-logic-or-performance`, `request-point-not-met`, `unhandled-input`, `missing-interaction-or-visual-state`, `rule-or-scope-not-followed`, `format-or-lint`, or `other` when none fits. It is a label for the run record and does not change what the finding holds.
- `confirmed` is `true` only when your check showed the point is not met, by running something or tracing the whole path. A point you could not settle is `false`.
- When the change could not be checked at all, give `{"result":"blocked","blocker":"why"}` instead.
