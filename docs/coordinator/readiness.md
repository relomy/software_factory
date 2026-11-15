How the `readiness` command assesses an issue, publishes the result and continues from a human answer.

## Assess

`readiness` fetches an issue through `gh`, pins its exact title, body and source branch head, saves the task manifest owner-only, and runs one readiness-only Sandcastle task. The repository is inferred from `origin`; `--issue` is the issue number. Task identity, retry behavior, fetching, Sandcastle execution and evidence capture are shared across issues. Readiness reads no `.factory.json` and runs no setup.

```sh
node coordinator/cli.mjs readiness \
  --repo /path/to/project \
  --issue 247 \
  --branch main \
  --codex-home "$HOME/.local/share/software-factory/codex-home"
```

The readiness `--issue` is also the explicit source issue for the `agent:in-progress` label on the readiness-only child. `--source-issue <number|owner/name#number>` is optional and may only restate it; a different one is refused. A saved association that differs from `--issue` is refused on a setup retry or continuation. See [issue-activity.md](issue-activity.md#readiness).

The task id defaults to `github-<owner>-<repo>-issue-<number>-readiness`; `--task-id` names a previously pinned task. A proven failed pre-model setup can be retried with `--retry-setup` (see [run-lifecycle.md](run-lifecycle.md#recovery)). Completed readiness cannot be retried. Repository-specific pinned input values and results stay task data; execution and publication policy live in the coordinator.

Readiness attempts write owner-only setup or preflight evidence: pre and post source head and status, task-workspace head and status, the denied-write probe stderr, and changed-path kinds (`tracked-change` or `untracked`). Provider credential values are never captured.

## Publish

```sh
node coordinator/cli.mjs readiness publish \
  --repo /path/to/project \
  --issue 247 \
  --task-id github-owner-project-issue-247-readiness
```

Publication adds the `needs-human` label, removes only `agent:readiness` when present, and preserves every unrelated label. It places one comment marked with task and readiness-attempt identity. A retry finds the marker before posting and records the comment URL, time and label outcomes in an owner-only publication record. When the result label is absent from the GitHub repository, the command creates it with a neutral gray color before applying it. Publication never reruns readiness or calls a model.

`readiness publish` and answer continuation act only on a `needs-human` end that has `state.questions`.

## Continue from a human answer

A published question ends its run. To continue, name the ended task and one comment on that issue:

```sh
node coordinator/cli.mjs readiness continue \
  --repo /path/to/project \
  --issue 247 \
  --task-id <exact-published-parent-task-id> \
  --answer-comment-id 123456789 \
  --branch main \
  --codex-home "$HOME/.local/share/software-factory/codex-home" \
  --state-dir "$HOME/.local/share/software-factory/coordinator"
```

Continuation fetches the named comment and requires a still-open issue, the latest published readiness question, unchanged pinned issue requirements, a non-empty human comment newer than the question, and a completed `needs-human` parent run. Factory readiness comments and answers for a superseded question are rejected. The answer body and SHA-256 digest, source comment ID and URL, question comment ID and digest, readiness-attempt identity, and parent and child task identities are recorded in owner-only state. The parent's history is retained; each answer creates a distinct readiness-only child run whose request contains the pinned answer. Readiness results do not authorize implementation.

A parent whose task id is not the generated `github-<owner>-<repo>-issue-<number>-readiness` form needs its exact saved `--task-id` and `--state-dir`. If its saved request manifest is outside `requests/<task-id>.json`, also pass its exact path with `--parent-request`. Such a parent is accepted only when the request and completed attempt agree on the task, its published record agrees on task, repository, issue and current question, and the issue title and body still match the pinned request. The child stays linked to that parent identity, and the parent's state, request, publication and phase evidence remain untouched.

The source issue for the child's activity label is `--issue` (an explicit `--source-issue` may only restate it); it must match the parent's saved association, which is refused before the answer is pinned when it differs, and a legacy parent with none takes `--issue`. Preparation and dispatch never add activity ([issue-activity.md](issue-activity.md#readiness)).

The trigger is local command invocation; no polling, comment event or label trigger is configured. Repeat dispatch for the same unchanged answer resolves to its child run. If the dispatcher stopped after pinning but before the child state was created, repeating the command can start that same child identity; the lease prevents two child runs from executing at once. If the comment was edited after pinning, continuation fails closed; `--repin-answer` records the previous digest and body and authorizes a new child identity for the edited content.

The linked answer chain stops after three answer-driven runs total (`MAX_ANSWER_RUNS` in `coordinator/readiness.mjs`, shared by descendants). A later question stays `needs-human`; publish it by naming its child `--task-id`, then answer it with the same `readiness continue` command. Each child is readiness-only and respects the run deadline.
