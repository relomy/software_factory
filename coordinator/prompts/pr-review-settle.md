Settle each suspicion below: find out whether it is real.

{{suspicions}}

Make the problem happen, or trace it from trigger to effect. Prefer a throwaway test or command where one can show it. Leave the code as you found it.

You are done when every numbered suspicion has one outcome:

- `confirmed`: you made it happen or traced the whole path. `reason` says how. `severity` is `required` when it must change before merging, otherwise `optional`. It is what you say about the finding, not a blocking verdict. The finding's `mistakeType` from the list turn is kept as it is; do not give one here.
- `ruled-out`: you showed it cannot happen. `reason` names what you ran, or the code that prevents it.
- `blocked`: you tried and could not tell. `reason` names what you tried and what stopped you.

Give exactly one `<factory-result>` block holding JSON, and nothing after it, with `severity` set to `null` unless the outcome is `confirmed`:

<factory-result>{"result":"settled","outcomes":[{"number":1,"status":"confirmed","severity":"required","reason":"How you know."},{"number":2,"status":"ruled-out","severity":null,"reason":"What prevents it."}]}</factory-result>
