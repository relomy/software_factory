# Local coordinator skeleton

This no-model skeleton makes the factory phase policy reviewable before connecting agent calls. Run the deterministic fixture directly from the repository root:

```sh
node coordinator/cli.mjs run --task coordinator/fixtures/human-question.json
```

It runs readiness, implementation, checks, review, and correction phases from scripted fixture outcomes. The fixture has two blocking reviews and two corrections, then ends at `needs-human` with the question recorded. State and the single-active-task lease default to `~/.local/share/software-factory/coordinator/`; pass `--state-dir <path>` for a separate local coordination domain. Each task id can be run once because resume/reconciliation is not implemented yet.

The engine depends on `phaseRunner.run(phase, context)`. `FixturePhaseRunner` is deterministic and has no model, repository, GitHub, or Sandcastle access. The next integration replaces that fixture adapter with bounded Sandcastle calls: use `run()` for independent readiness/review/implementation invocations, `createSandbox()` when sequential phases need the same branch, Sandcastle's structured output and abort signal support, and its returned commit identities. Keep deterministic project checks and the factory policy gates in the coordinator.

The filesystem lease serializes all tasks sharing one state directory. A process crash leaves its lock in place deliberately, so another process cannot silently duplicate work. Inspect the lock owner and process before removing a stale lease by hand. Crash recovery and resuming an incomplete state record are not implemented.

Terminal `human-review` and `needs-human` states are handoffs. This coordinator has no GitHub adapter, merge operation, deployment operation, or trigger integration.
