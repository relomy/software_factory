Now check the change against your list: `git diff {{baseCommit}}...HEAD`.

These configured checks already passed on this commit:
{{checks}}

Spend the check on what they cannot catch, and run only the tests that settle a point.

For each point, try to show it is not met. Look for a case it covers that the change misses, a place it applies that the change did not touch, or a path that gets around it. Run a throwaway test where one can show it. The change's own tests show only what the author thought of. Leave the code as you found it.

Report each point that is not met: what breaks it, where, and what would meet it. A problem that only an edit to the pull request's title or description could resolve does not make a point unmet, unless it is about the screenshots: report it as an optional point. Report each point you could not settle: what you tried, and what stopped you. Then give the numbers of the points that are met, on one line. You are done when every number on your list appears.

## PR description (the author's claims, not facts)

{{currentPrTitle}}

{{currentPrBody}}

{{browserValidation}}
