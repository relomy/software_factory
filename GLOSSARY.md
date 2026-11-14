# Software Factory

Coordinates implementation and review work against software repositories and their issue trackers.

## Language

**Source repository**:
The operator's repository from which a factory run takes its starting point. It remains distinct from the run repository.

**Run repository**:
A repository owned by one factory run, independent of the source repository and other runs. It holds the run's work and history through execution and recovery. It is pinned to the run's starting commit and never falls back to the source repository, even when its own storage is unusable; a run that cannot reopen it is reported and its storage is retained.

**Task workspace**:
The working files used by a factory task's model and checks. It belongs to the run repository.

**Task ID**:
Identifies a logical unit of coordinator work and its saved state. A task can have multiple runs.

**Run ID**:
Identifies one execution and correlates its diagnostics. A task ID identifies the work; a run ID identifies an execution of that work.

**Standards review**:
The review stage that checks a change against the repository's documented rules and a baseline of code smells. It is distinct from correctness (does the code work and is it safe) and spec (does it do what was asked).

**human-review**:
The success handoff: the factory finished its own steps and a human takes it from here. It is distinct from `needs-human` (the factory stopped before finishing). One `human-review` end is not a ready pull request: when the review result was unreadable and the reviewer committed nothing, the run still ends `human-review` (the factory published the pull request and its checks passed on the head; only the structured verdict is missing), but the pull request stays draft, the raw review is posted on it as a comment (or kept in the run state when there is no pull request), and exit 0 there does not mean the pull request is ready. An unreadable review result with a reviewer commit ends `needs-human` (`invalid-result`) instead.

**needs-human**:
The run stopped before the factory finished its own steps, at a point where only a human can decide how to continue, and nothing it produced is lost. It is distinct from `failed` (the factory broke or the work did not happen) and from `human-review` (the success handoff, where the factory finished its own steps). Every `needs-human` end carries a reason kind, and the CLI exits 3 for all of them:

- `question`: the model asked a product question that needs a human decision.
- `correction-exhausted`: a hook bypass that correction could not fix within its budget.
- `invalid-pr-text`: the reviewer's commit changed the pull request but the title or body it returned was missing or unusable; nothing was published for that commit.
- `invalid-result`: the model's result block was still invalid after the resume (implementation, correction, and review with a reviewer commit).
