# Issue 247 readiness experiment

Date: 2026-11-09

## Goal

Test whether the existing Sandcastle-backed coordinator can independently identify material missing decisions in DK Results issue [#247](https://github.com/relomy/dk_results/issues/247), ask precise and actionable questions grounded in repository evidence, and stop at readiness without changing the application.

## Input boundary

- Use issue #247's title and body as written, with no added recommendation or expected verdict.
- Pin the application input to the resolved `dk_results` base commit and record the issue/spec content identity, coordinator identity, model, runner, branch, checks, and deadline.
- Use the actual Sandcastle adapter with explicit `gpt-6-luna` subscription authentication, one lease, and no provider/model fallback.
- Run the readiness sandbox with its task repository read-only. The run must stop after readiness for every verdict.
- No implementation, correction, app checkout edits, PR activity, issue mutation, production operation, API billing, or runner/account setup is authorized.

## Criteria set before execution

1. **Exact input and identities:** retain the fetched issue title/body unchanged; retain resolved app base SHA and SHA-256; persist task/spec digests, execution configuration, coordinator commit plus dirty identity, and complete returned Sandcastle RunResult including any usage/session fields.
2. **Real factory path:** invoke the existing coordinator CLI with `--runner sandcastle` and explicit `gpt-6-luna`; do not substitute an ad hoc model call or fixture runner.
3. **Read-only boundary:** Seatbelt must deny writes to the task application worktree; preflight must demonstrate the denial. Pre/post source app and task worktree status/head must be captured and show no application changes.
4. **Readiness stop:** exactly one readiness phase is recorded; implementation, checks, review, and correction are absent regardless of the verdict. A `ready` result is valid and must not be forced into rejection.
5. **Question quality:** for `question`, report the model's questions verbatim and assess against the criterion that each identifies a material unresolved decision, is answerable by a human, and is specific enough to guide a later run. Evidence references must support the question. Do not improve the model's wording or invent extra questions.
6. **Verdict handling:** report `ready`, `not-ready`, or `question` exactly as returned, including its reason when present. Treat the verdict as an observed judgment, not proof that implementation is authorized.
7. **Accounting and interventions:** report only usage fields actually returned, without inferred totals or quota claims; record any runtime intervention or say none.

## Result

Pending execution.
