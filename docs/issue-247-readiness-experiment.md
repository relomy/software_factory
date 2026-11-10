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

Completed 2026-11-09 using the actual coordinator CLI, pinned Sandcastle adapter, and explicit `gpt-6-luna`. The model verdict was **`question`**; the coordinator mapped it to **`needs-human`**. No implementation phase ran.

### Verdict and questions returned verbatim

1. “Should the rule ban only `datetime.datetime.now`, or also `date.today()` and `time.time()`?”
2. “For the existing direct `datetime.datetime.now()` calls in `src/`, should this change inject clocks throughout or use temporary per-file ignores for calls that remain as defaults? If ignores are allowed, which files may retain them?”

Both questions identify answerable policy choices. A read-only search at the pinned application head found 11 `datetime.datetime.now(...)` calls across `pipeline.py:38,40`, `collector.py:298`, `lobby/common.py:34`, `vip_presence.py:106,118`, `dkcontests.py:504`, `discord_bot.py:128,141`, and `db_main.py:87,150`; no `date.today()` calls; and 3 `time.time()` calls at `discord_bot.py:27,366` and `cookies.py:165`. The model did not include file references or the count in its returned questions; these source references are the experiment's independent evidence for them.

### Criteria review

| Criterion                     | Outcome     | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact issue and identities    | **Partial** | The exact title/body, issue metadata, app SHA, Git blob spec revision, task/spec SHA-256 digests, coordinator commit/dirty digest, and complete raw RunResult were retained. The coordinator state omitted the auth-directory path and deadline; the owner-only audit records the exact invocation configuration.                                                                                                                                    |
| Real factory path             | **Pass**    | `coordinator/cli.mjs` used `--runner sandcastle`, `gpt-6-luna`, the task-owned Codex home, one shared state-directory lease, and no provider/model fallback.                                                                                                                                                                                                                                                                                         |
| Read-only boundary and status | **Partial** | Seatbelt mounted the task runtime read-only. Its preflight rejected a worktree `touch` before the model call, and source app head/status were clean and unchanged before and after. The coordinator's pre/post worktree guards passed. The adapter did not retain the preflight stderr or a durable task-worktree status snapshot; Sandcastle removed the temporary worktree on close. The audit records those values and how they were established. |
| Readiness stop                | **Pass**    | The saved history contains exactly one completed `readiness` phase. There are no implementation, checks, review, or correction entries.                                                                                                                                                                                                                                                                                                              |
| Question quality              | **Pass**    | The questions name the API-scope choice and the per-call clock/ignore choice. Both are answerable and supported by the pinned-source search above. The model supplied no citations in its wording.                                                                                                                                                                                                                                                   |
| Verdict semantics             | **Pass**    | The model's `question` verdict was preserved verbatim and ended at `needs-human`. In the current coordinator, `not-ready` maps to `triage`; `ready` under this mode maps to `readiness-complete`. No verdict authorizes implementation.                                                                                                                                                                                                              |
| Usage and interventions       | **Pass**    | One model iteration returned usage and a session ID, preserved in the raw result artifact. Two earlier attempts stopped before model invocation; both errors and the successful third attempt are retained. No usage total or quota claim is inferred.                                                                                                                                                                                               |

### Identities and usage

- Issue: [relomy/dk_results#247](https://github.com/relomy/dk_results/issues/247), open with `needs-info` at capture. The exact title and body are in the owner-only `issue-247-raw.json`.
- Application base and pre/post source head: `949cb65b49947c1ef6c6ea3bdab1bf87dc5e7296`; source checkout status was clean before and after.
- Issue spec revision: Git blob `e082b56d5c90e9803de806e6b1a0ae9abf3b7acb`, computed from exact title + two LF bytes + exact body.
- Successful-run task content digest: `6b93ddff66a437fa78508290d28ceac9aa9e934110aed0045aaaa897c7575585`; spec content digest: `153a18af80e7f5db58bc323ecde79077c96bb297d9a6cc800c7b6a50be713677`.
- Coordinator identity: commit `6bc263779c2e13c18ea55c697d4bc82cf2ced2b7`, dirty because the pre-existing untracked fixture directory remained present; dirty digest `39012d285924639426eeffec348241d67bf1514b69617827580de568946ccc8b`. Pre/post status and digest match.
- Returned per-iteration usage: `inputTokens: 13306`, `cacheCreationInputTokens: 0`, `cacheReadInputTokens: 62464`, `outputTokens: 584`. These are reported as returned; they are not summed or interpreted as quota usage.

### Attempts and limitations

Attempts 1 and 2 failed during local Sandcastle task-repository setup, before a model invocation: the first tried to recreate an existing local `main`; the second found `main` still checked out in the clone root. The bounded factory setup fixes were committed locally as `116d82a` and `6bc2637`. The successful third attempt used the same issue body and app base with a fresh task ID. Its intervention note records both setup failures.

The readiness-only stop and its deterministic test are in local commit `5a6f1db`; the criteria were committed before execution as `ea62c8b`. No commits were pushed. No app files, branches, labels, comments, PRs, or production systems were changed. The previous untracked fixture was preserved.

The durable raw result includes all returned fields, iteration usage, session ID, stdout, commits, log path, and explicit encodings of undefined/function values. The post-run runtime repository root is detached and no-checkout; its deleted-path status is the result of that clone setup, not an app worktree diff. The temporary Sandcastle worktree itself was removed on close. The audit records its validated pre/post head and clean status based on the coordinator guards, while noting that the adapter did not persist those guard outputs directly.

Owner-only artifacts are retained under `/Users/alewando/.local/share/software-factory/coordinator/issue-247-readiness/`: [attempt audit](/Users/alewando/.local/share/software-factory/coordinator/issue-247-readiness/attempt3-audit.json), [successful task state](/Users/alewando/.local/share/software-factory/coordinator/issue-247-readiness/dk-results-issue-247-readiness-attempt3.json), and [raw Sandcastle RunResult](/Users/alewando/.local/share/software-factory/coordinator/issue-247-readiness/evidence/dk-results-issue-247-readiness-attempt3/readiness-attempt-001-ad9307bf-49f1-4579-85d8-15e6bf7ea11c.json). Failed setup attempts and their error artifacts remain in the same directory.

The only human decision now needed is to answer the two questions above. The issue remains unchanged and no implementation should start until a human gives a separate implementation authorization.

## Follow-up: repeatable setup path

The readiness experiment did **not** post an issue comment; the issue's comments were also confirmed empty by a read-only `gh issue view` query during the follow-up tooling work. No comment was posted as part of this change.

The repeatable command is documented in [the coordinator README](../coordinator/README.md#issue-247-readiness-only-command). It fetches the live issue title/body but pins a stable task id and the first prepared application base. A retry is limited to a failed readiness phase with evidence that setup stopped before model invocation. Newly captured attempts retain explicit pre-model status, while the two historical failed attempts and successful attempt 3 remain separate preserved artifacts under their original ids. Existing historical branch setup failures are accepted only by matching their recorded failure messages and retained evidence. The earlier state does not contain auth-directory/deadline fields, so the retry event adds the exact new execution configuration without backfilling or altering those historical fields.

The adapter now records owner-only per-attempt setup/preflight evidence for the invocation configuration, source repository head/status before and after, task worktree head/status before and after, and the Seatbelt denied-write probe's stderr. Dirty coordinator provenance identifies tracked changes separately from untracked paths; it does not record file contents in the identity summary. Deterministic tests cover retry eligibility, terminal-state denial, branch setup, and the read-only boundary. No new model call was made during this follow-up.

### Setup-failure retro and bounded prevention

Both setup failures came from branch ownership assumptions in the adapter: the clone already had a local `main`, then Sandcastle could not create its named worktree while the clone root still had `main` checked out. Neither failure reached Codex. The fixes in `116d82a` and `6bc2637` make local branch reuse explicit and detach the clone root before Sandcastle creates its worktree. The missing operational safeguard was a scripted, stable-identity retry path that distinguishes setup failure from a model attempt. The follow-up adds that path, retains pre-model evidence, and caps it at one explicit retry per task. A second setup failure stops for inspection rather than encouraging another task id or unbounded retries. This change adds no runner, account, generic recovery framework, or issue mutation.

## Follow-up: shared readiness CLI and publication

On 2026-11-09, the one-off `coordinator/issue-247-readiness.mjs` entry point was replaced with the shared `coordinator/cli.mjs readiness --repo <checkout> --issue <number>` command. The command owns fetch, identity capture, bounded setup retry, Sandcastle execution, and publication; each issue contributes only its pinned request and saved result. Regression tests cover a second issue identity, label preservation, the shared label policy, and retry after the comment succeeded but label reconciliation failed.

Before publication, the issue was read again with GitHub CLI: it was open, had no comments, and had the unrelated `needs-info` label. The saved `question` result was then published without running Sandcastle or making a model call. [The comment](https://github.com/relomy/dk_results/issues/247#issuecomment-6750777284) contains the exact two questions from the retained readiness result and marker `dk-results-issue-247-readiness-attempt3/readiness-1`. The factory applied `needs-human`, preserving `needs-info`; `agent:readiness` was absent, so no request label was removed. Because the repository lacked `needs-human`, publication created that repository label with neutral gray `ededed` before applying it. The issue remains open. The owner-only publication record preserves comment URL/creation time, task+attempt identity, whether the result label was created/applied, whether the request label was removed, and final labels.

The shared coordinator uses GitHub CLI operations through its own publication adapter. Sandcastle v0.14.0's generated consumer prompts and GitHub tracker registry provide list/view/close setup and prompt instructions about comments; `docs/agents/issue-tracker.md` and `docs/agents/triage.md` are contributor guidance for Sandcastle's own repository, not consumer guidance for this factory. None of those sources provides retry-safe task/attempt publication, so marker reconciliation, publication state, and label policy remain coordinator responsibilities. This source-boundary correction was made on 2026-11-09 after reviewing the Sandcastle v0.14.0 source pinned by `software_factory@c807aef51d3ef3855602a95c423ccc6ee79bebdd`.

On 2026-11-09, concurrent publication was covered with a deterministic test using the coordinator's existing state-directory task lease. It proves a second publisher cannot enter comment reconciliation while the first is active, only one comment is created, the pinned readiness result is not changed or rerun, unrelated labels survive, and the lease is cleaned up.
