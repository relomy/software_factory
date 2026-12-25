Settle each suspicion below: find out whether it is real.

{{suspicions}}

Make the problem happen, or trace it from trigger to effect. Prefer a throwaway test or command where one can show it. Leave the code as you found it.

You are done when every numbered suspicion has one outcome:

- `confirmed`: you made it happen or traced the whole path. `reason` says how. `severity` is `required` for a correctness bug, a deviation from the spec or an acceptance criterion, or a break of a written rule in the coding standards, and `optional` otherwise. It is what you say about the finding, not a must-fix rating. The finding's `mistakeType` from the list turn is kept as it is; do not give one here.
- `ruled-out`: you showed it cannot happen. `reason` names what you ran, or the code that prevents it.
- `blocked`: you tried and could not tell. `reason` names what you tried and what stopped you.

Give your result as your final output, in its `report` member, with `severity` set to `null` unless the outcome is `confirmed`:

{"report":{"result":"settled","outcomes":[{"number":1,"status":"confirmed","severity":"required","reason":"How you know."},{"number":2,"status":"ruled-out","severity":null,"reason":"What prevents it."}]}}
