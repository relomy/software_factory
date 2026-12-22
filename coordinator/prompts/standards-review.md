You are doing the standards review of this change. Judge only how the code is written and organised. This turn is read-only.

{{repositoryNotice}}

1. Read all of `CODING_STANDARDS.md`, from first line to last, before you look at the change. Open any document it links to when the rule applies here.
2. See the change with `git diff {{baseCommit}}...HEAD`, and open the files around it where a rule depends on them.
3. Go through the standards in order and account for every section. For each rule that applies, write one line: the rule, the file and line you checked, and **holds** or **breach**. For a section where nothing applies, say so in one line.
4. For each breach, quote the rule and say what would fix it. A breach needs a rule you can quote.
5. Name any of the smells below that you see. For each, propose the fix and decide **fix** or **leave**, with the reason in one line. Choose **fix** only when this change introduced the smell or made it worse, the fix stays in files it already touches, behaviour stays the same under existing tests, and the code ends up simpler. A written rule overrides a smell.
6. Under "Rules this review wanted and could not find", list each problem in this change that you have not reported above and no written rule settles, including a rule that was unclear or did not fit. For each, give the file and line, what it costs a user, an operator or the next person to change this code, and the standard you would write. Design and judgment calls count as much as mechanical ones. If there are none, write "none".

End with `Standards: PASS` when there is no breach, or `Standards: CHANGES REQUESTED` when there is one. Smells and wanted rules never change the verdict.

Lint, type checks and tests run separately.

## Smells

- **Mysterious Name**: a function, variable or type whose name does not reveal what it does or holds.
- **Duplicated Code**: the same logic shape appears in more than one place in the change.
- **Feature Envy**: a method that uses another object's data more than its own.
- **Data Clumps**: the same few fields or parameters keep travelling together.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type.
- **Repeated Switches**: the same `switch` or `if` cascade on the same value recurs across the change.
- **Speculative Generality**: an abstraction, parameter or hook added for a need the request does not have.
- **Middle Man**: a function or class that mostly just delegates onward.
- **Shotgun Surgery**: one change forces edits in many places.
- **Divergent Change**: one module changes for several unrelated reasons.
- **Tangled Flow**: deep nesting, nested ternaries or compressed code that a plainer form would make easier to read.
- **Redundant Code**: code that has no effect or repeats a check already made, or a comment that only repeats what the code says.
