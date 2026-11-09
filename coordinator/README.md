# Local coordinator skeleton

This coordinator keeps factory phase policy separate from Sandcastle's execution API. Run the deterministic fixture directly from the repository root:

```sh
node coordinator/cli.mjs run --task coordinator/fixtures/human-question.json
```

It runs readiness, implementation, checks, review, and correction phases from scripted fixture outcomes. The fixture has two blocking reviews and two corrections, then ends at `needs-human` with the question recorded. State and the single-active-task lease default to `~/.local/share/software-factory/coordinator/`; pass `--state-dir <path>` for a separate local coordination domain. A saved `checks-failed` task can use the narrow `--resume-checks` path described below; this is not general crash recovery.

Sandcastle task files use a normalized shape: `id`, optional `title`, `request`, and `input` with full Git object ids for `head` and `specRevision`. The object ids identify source revisions. State separately stores SHA-256 digests for canonical task content and the title/request content; those digests are content identities, not Git object ids. The coordinator also pins its Git commit and, when dirty, a SHA-256 digest of tracked changes and untracked file contents. Execution state records the configured runner, model, source repository path, branch, and exact check commands.

The engine depends on `phaseRunner.run(phase, context)`. `FixturePhaseRunner` is deterministic and has no model, repository, GitHub, or Sandcastle access. `SandcastlePhaseRunner` supplies the production execution seam using Sandcastle's `createSandbox()` and reusable worktree handle, explicit Codex calls, abort signals, logging, and returned commit identities. Deterministic project checks and the factory policy gates remain in the coordinator.

## Sandcastle execution mode

The optional `SandcastlePhaseRunner` pins `@ai-hero/sandcastle@0.14.0` locally to this directory. Install its locked dependency without lifecycle scripts:

```sh
npm ci --prefix coordinator --ignore-scripts --no-audit --no-fund
```

An explicit run has this shape:

```sh
node coordinator/cli.mjs run \
  --task /path/to/task.json \
  --runner sandcastle \
  --repo /path/to/project \
  --branch factory/task-123 \
  --model gpt-6-luna \
  --codex-home "$HOME/.local/share/software-factory/codex-home" \
  --check 'npm test'
```

The Sandcastle mode is opt-in; fixture mode remains the default. It requires an explicit task branch, model, task-owned Codex home, repository path, and one or more `--check` commands. The auth directory and `auth.json` must be owned by the executing user and owner-only; the personal `~/.codex` directory and symlinked auth file are rejected. Check commands come from trusted local configuration/CLI arguments, never from task text. They execute inside the Seatbelt worktree, one at a time, with a ten-minute per-check limit; the task deadline defaults to 15 minutes and can be set with `--deadline-minutes`. Seatbelt receives only `CODEX_HOME` and its normal private runtime environment. The adapter rejects API-key entries and provider overrides in the target repository's `.sandcastle/.env` and verifies that none are present inside the sandbox. It does not fall back to another provider or model.

The adapter creates one Sandcastle worktree at the task's recorded base commit and reuses that sandbox across phases. Each readiness, implementation, review, or correction invocation is a fresh Codex call (`captureSessions: false`); the reviewer is instructed to make no edits, and the adapter rejects a changed or dirty worktree after review. Implementers may run the explicitly configured check commands before committing. The coordinator then runs those exact commands as the authoritative deterministic gate after implementation and every correction. Implementations and corrections must commit; the resulting Git head is what the coordinator records. Human approval remains a handoff, and the adapter does not push, merge, or deploy.

Sandcastle 0.14.0 exposes its structured `Output` helper on top-level `run()`, but not on reusable `createSandbox().run()`. Since phases need the same named task worktree, this adapter asks for one `<factory-result>` JSON block and strictly parses it, then the coordinator validates its shape. Sandcastle still supplies process invocation, sandboxing, worktrees, cancellation, logs, and commit identities.

No actual application task, sandbox, or model invocation was made while adding this adapter. A real run requires an operator-reviewed task file, repository path and base commit, branch, model, task-owned auth directory, and deterministic check commands. No pilot project or ticket is selected by this adapter.

The filesystem lease serializes all tasks sharing one state directory. A process crash leaves its lock in place deliberately, so another process cannot silently duplicate work. Inspect the lock owner and process before removing a stale lease by hand. General crash recovery is not implemented.

### Sandcastle project isolation and checks-only resume

The app checkout must not be nested under another project checkout for deterministic checks. In particular, uv discovers project and workspace metadata by walking parent directories; `--project` still permits ancestor discovery. This coordinator therefore makes a full, non-hardlinked clone of the requested app repository at `<state-dir>/runtime/<task-id>/repository`, verifies that its task branch matches the source branch, and creates the Sandcastle worktree inside that clone. The clone is outside the app checkout hierarchy, so a parent `pyproject.toml` cannot become visible through uv's ancestor search. The clone is not a Git worktree of the source repository.

Seatbelt mounts only the task-owned runtime, task uv cache, and supplied task-owned Codex home. The Python environment is created at the task runtime root and `UV_PROJECT_ENVIRONMENT` points there; check-specific temporary files also live beneath that root so tools that scan upward for virtualenv boundaries remain inside the permitted mount. `UV_CACHE_DIR` points at the task cache. Before Sandcastle computes its toolchain PATH, the runner resolves Git through `xcrun` and temporarily prefers the Command Line Tools Git binary; this avoids `/usr/bin/git` triggering xcrun's shared host temp cache under Seatbelt. These are per-task paths, not mounts of the user's home or global temp directory.

`--resume-checks` is a narrow recovery path for a saved `checks-failed` task. It requires the same task id, base head, spec revision, task/spec content digests, coordinator commit/dirty digest, and execution configuration, plus a completed failed check attempt. It resumes at the saved current app head, skips readiness and implementation, and may use the remaining portion of the existing two-cycle correction limit. An optional `--intervention <note>` records the operator's reason for resuming. Human questions and resume actions are recorded in the task event history. Check attempts retain their head, outcome, findings, and attempt-specific diagnostic filenames. If a deterministic check times out or is cancelled, Sandcastle's streaming callback preserves a bounded stdout tail and an error JSON records the head, attempt, reason, and unavailable stderr; stdout truncation is marked explicitly. Questions still end at `needs-human`; after successful checks the ordinary fresh-context review runs against the exact current head and task/spec content. It refuses mismatched identity or any other saved state. This does not provide general crash recovery or restart of an interrupted model phase.

Terminal `human-review` and `needs-human` states are handoffs. This coordinator has no GitHub adapter, merge operation, deployment operation, or trigger integration.
