# Software Factory

Coordinates implementation and review work against software repositories and their issue trackers.

## Language

**Task ID**:
Identifies a logical unit of coordinator work and its saved state. A task can have multiple runs.

**Run ID**:
Identifies one execution and correlates its diagnostics. A task ID identifies the work; a run ID identifies an execution of that work.

**Standards review**:
The review stage that checks a change against the repository's documented rules and a baseline of code smells. It is distinct from correctness (does the code work and is it safe) and spec (does it do what was asked).

**needs-human**:
The run stopped before the factory finished its own steps, at a point where only a human can decide how to continue, and nothing it produced is lost. It is distinct from `failed` (the factory broke or the work did not happen) and from `human-review` (the success handoff, where the factory finished its own steps). Every `needs-human` end carries a reason kind, and the CLI exits 3 for all of them:

- `question`: the model asked a product question that needs a human decision.
- `correction-exhausted`: a hook bypass that correction could not fix within its budget.
- `invalid-pr-text`: the reviewer's commit changed the pull request but the title or body it returned was missing or unusable; nothing was published for that commit.
- `invalid-result`: the model's result block was still invalid after the resume (implementation, correction, and review with a reviewer commit; produced by #107 and #108).
