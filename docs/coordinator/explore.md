How the `explore` command investigates an existing issue, bounds its context, saves evidence and drafts, and retries publication.

## Invocation

```sh
node coordinator/cli.ts explore --repo /path/to/checkout --issue 133 --codex-home /path/to/task-owned-auth --claude-token-file /path/to/private-token --state-dir /path/to/private-state
```

Explore starts only on explicit invocation. It pins the checkout's current HEAD (or an explicit full SHA from `--starting-commit`) in an independent run repository (see [sandbox-boundaries.md](sandbox-boundaries.md#repositories-and-sandboxes)), uses the native Sandcastle sandbox for investigation, and posts a self-contained issue comment automatically. Each invocation has a fresh run ID and comment. The repository is a local checkout with a GitHub `origin`; the target must be an existing issue, not a pull request.

Sandcastle is the default runner. `--model` is optional: without `--provider` and `--model` the issue's footer or the Explore default chooses ([coordinator README](../../coordinator/README.md)). Codex needs a task-owned `--codex-home`, under the usual auth-directory rules, and Claude `--claude-token-file`. A `Model:` entry that cannot be used ends the run before model work and leaves one refusal comment on the issue; a repeat does not add another. `--runner fixture` serves injected coordinator fixtures; an unscripted fixture invocation cannot generate a report.

Explore creates no delivered fix, commits, pushes, pull requests or deployments. An ordinary Explore also creates no tickets and never closes its request issue; for an architecture review the host files [candidate issues](#candidate-issues), then [closes the review issue](#closing-the-review-issue). The coordinator owns Explore's label effects on its source issue ([issue-activity.md](issue-activity.md#explore)). The `agent:in-progress` activity label is added once the agent can start real work (after context loading, the preflight and the sandbox probe, just before its first model turn) and removed after cleanup and the final-end save. A run that ends badly or does not publish its report adds `agent:needs-attention`, and a published `needs-decision`, `resolved` or `stale` verdict adds `needs-decision`. No label affects the investigation, report or exit code. It investigates with disposable experimental edits; the runner rejects recorded commits or a moved HEAD, and the run keeps its repository and worktree, including uncommitted and untracked work, with nothing from them delivered ([sandbox-boundaries.md](sandbox-boundaries.md#repositories-and-sandboxes)).

## Setup

Explore runs the target's `.factory.json` `setup` commands and none of its `checks` ([ADR 0011](../adr/0011-prepare-setup-inputs-on-the-host.md), "Amendment: Explore runs setup"). The semantics are in [target-repos.md](target-repos.md#setup-semantics) and the private Git dependencies in [private-git-setup.md](private-git-setup.md); this section states only what differs for Explore.

- **Setup only, never checks.** `openRunner` in `coordinator/explore/investigation.ts` hands the commands to `createPhaseRunner` as `setup` and an empty `checks`. The test "Explore hands the target's setup commands, and no checks, to the runner" (`coordinator/explore-setup.test.ts`) pins it.
- **Read from the starting revision.** `loadExploreSetup(repositoryPath, commit)` in `coordinator/explore/setup.ts` reads the file from the run repository at the run's pinned starting commit (the checkout's HEAD, or the full SHA given to `--starting-commit`), never the working tree.
- **Model sandbox, before any model turn, through the host preparer.** Setup runs as the sandbox opens, with host-prepared inputs mounted read-only. Private Git dependencies are prepared exactly as for Implement, and credentials stay on the host. `openTaskSandboxes` (`coordinator/task-sandboxes.ts`) calls `prepareSetup` only when there are setup commands, and `TaskWorkspace.open` (`coordinator/sandcastle-runner/task-workspace.ts`) wires `settings.createSetupPreparer`. There is no second preparation path.
- **Silent when there is nothing to run.** A target with no `.factory.json`, or with a valid one whose `setup` is absent or empty, behaves as before: no limitation is added.
- **A bad config degrades.** Explore uses only `setup`, but `loadExploreSetup` has `loadFactoryConfig` validate the whole file, so a `checks` or `handoff` problem costs it the setup too. A `.factory.json` that is present but unusable (not valid JSON, an unknown field, `setup`, `checks` or `handoff` not in the required form, a missing or empty `checks`, or unreadable at the starting revision) runs with no setup and adds a limitation (`CONFIG_REASONS` and `configNote` in `coordinator/explore/setup.ts`). The limitation gives one fixed reason and never the file's text. Implement and Review refuse such a file before anything starts.
- **A failed setup degrades.** A setup command that fails, or a host that cannot prepare the inputs (the fetch, a missing grant or credentials), does not fail the run. `exploreWithSetupFallback` (`investigation.ts`), using `setupFailureOf` and `hostPreparationFailureOf` (`coordinator/sandbox-setup.ts`), discards the failed runner and its task workspace, reopens a fresh one with no setup and reads on. `withSetupNote` appends the limitation (`setupFailureNote`, `HOST_PREPARATION_NOTE`). Only a failed setup command is also added to `checksNotRun`, when the list has room; config and host failures add a limitation only. The note for a failed setup command names that command, taken from the target's config, and its exit code or timeout, with a fixed hint for a uv Git fetch failure. It carries none of the command's output (`setupFinding` with `withOutput: false`). The host-preparation note names no fetch, grant, credential or path (`HOST_PREPARATION_NOTE`), and a config note gives only its fixed reason.
- **What still ends the run.** An abort or interrupt, a failed sandbox probe, an auth preflight failure or a model error is not a setup degradation. `exploreWithSetupFallback` rethrows when `signal.aborted`, when there was no setup, or when the error is neither a setup failure nor a host-preparation failure. A failed setup also ends the run when its cleanup fails: if discarding the failed runner or its task workspace throws, the cleanup error is kept beside the setup error (`retainExecutionLease`) and the setup error is rethrown, so no fresh runner opens.
- **The prompt knows.** The exploration and architecture-review prompts say the workspace was set up, and not to re-run installs, only when setup ran (`setupRan`, `SETUP_RAN_NOTICE` in `coordinator/prompts.ts`, the `{{setupNotice}}` slot in `coordinator/prompts/exploration.md` and `architecture-review.md`). A degraded run says nothing of the kind. An architecture review keeps the setup note too.

## Architecture review

A **Review issue** (see [GLOSSARY.md](../../GLOSSARY.md)) runs the architecture-review prompt. Its result adds `candidates` (at most two, with no verdict) and `areasExamined` (required, not empty), which the report shows as "Proposed candidates" and "Areas examined" after the findings. The limits are in `coordinator/architecture-review-result.ts`. A result that breaks them gets the same resumed turn as any other unusable result, and a run that still breaks them fails and publishes nothing; a deadline report skips such a draft. An ordinary Explore drops both members unread. Factory markers, `details` and `summary` tags, unclosed code fences and text that reads as a candidate footer are neutralised.

### Candidate issues

After a review's report is published on a normal end (`complete` or `inconclusive`), the host files each candidate as its own top-level issue in the same repository, labelled `needs-triage` and `architecture` and nothing else (never `agent:implement`) ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md), amendment of #896). The title is the candidate's; the body is its brief (problem and evidence, options with trade-offs, open questions) with no verdict, and its last line is this footer, built by the host from the run id and the review issue's number:

```text
Proposed by Explore run <run-id> from architecture review #<issue>
```

The format is fixed: searches and counts rely on it. No candidate, an unpublished report, a failed run and a deadline run (its partial draft included) file nothing.

The record's `candidateIssues` lists each candidate's `title` and issue `number` (null until filed), and `status` shows them. Each number is saved as soon as its issue exists. Before creating an issue the host reads the issues, open and closed, that the run's saved writer login created in the repository: one with the candidate's title and a line equal to this run's footer is recorded instead of created. Nothing hidden is written to identify them, so an issue retitled or stripped of its footer before its number was saved is filed again.

A filing that fails, or returns no issue number, stops the filing: the report stays `published`, `terminationReason` stays `normal` unless the deadline or an interrupt stopped it, and the run exits 1. `candidateFilingError`, also printed to stderr, says what is not filed, why, and the remaining step, which is [`explore publish`](#retry-publication). It is removed once every candidate is filed.

### Closing the review issue

Once the report is published and every candidate is filed (a review with none included), the host closes the review issue as completed ([ADR 0009](../adr/0009-github-requests-operations-coordinator-decides.md), amendment of #896). An open review issue therefore means the review is still running or stuck. A failed run, a deadline run (its partial draft included), an unpublished report and a filing that stops short leave it open.

The record's `reviewIssueClosed` is `false` from the moment the review prompt is selected and `true` once the issue is closed; it is absent for an ordinary Explore. `status` shows it with the candidate issues, and the JSON printed at the end of the run carries both. The posted report comment is not edited to add them. The host reads the issue first, so one already closed (an earlier close went unconfirmed, or the operator closed it) is recorded as closed without a write, and a retry does not close an issue recorded as closed.

A close that fails, or that GitHub does not report as closed, ends the run like an unfinished filing: exit 1, and `reviewCloseError`, also printed to stderr, says why and gives the remaining step, [`explore publish`](#retry-publication).

## Deadline and context

`--deadline-minutes` accepts integers from 1 to 120, default 30, and bounds context loading, investigation and publication. Complete originating issue metadata and paginated comments, including prior factory comments, are passed as data. A 64 KiB UTF-8 context envelope rejects oversized originating discussion explicitly, without truncating it. Read errors and missing comment pages stop before investigation. A report larger than 60,000 characters is saved but not published; it is never silently shortened.

Linked context is selected from explicit references in the originating body and complete discussion, in appearance order, without following links inside references. The host considers at most 20 distinct candidates and attempts at most 5 supported reads. Supported references are GitHub issue URLs, `#number` and `owner/repo#number` mentions, GitHub blob document URLs, and relative Markdown document links (resolved from the repository root at the starting commit). Blob URLs use a single URL component for the ref; encode slashes in branch names. Linked issues include their complete discussion. Documents must be complete UTF-8 text, not binary files.

The separate linked-context allowance is 8 KiB per reference and 24 KiB total of serialized data. It measures the reduced content, not the raw GitHub payload: a linked issue is reduced to its number, title, state and state reason, label names, author, creation date and body, and each trusted comment to its author, creation date and body, after the trusted-author, complete-discussion and pull request checks have run on the full response; it never displaces the mandatory originating discussion. Oversized references are omitted whole. References to another repository are never fetched, since the writer credential is scoped to the run's own repository; they are recorded as `out-of-scope` (see [GLOSSARY.md](../../GLOSSARY.md)). Unsupported external sites, inaccessible references (a linked-reference read refused with HTTP 403, 404 or 410, such as a pull request, which the token cannot read, is recorded as `inaccessible` and the run goes on; a 401, a 5xx or a transport failure still stops it, and so does a 403 on the request issue read or any write), excess candidates and exhausted budgets are disclosed in saved `linkedContext` and in normal, partial and deadline failure reports; candidates beyond 20 are disclosed by count. This bounds selection rather than claiming exhaustive relevance: the investigator must identify the references it considered and qualify material omissions, including links within references that were not followed. The prompt receives reference data through native arguments, forbids further external traversal, and requires relevant repository inspection. The host ledger records full reads supplied to the investigator; it does not prove the model considered every supplied fact. Publication retry keeps this original context record and report without reloading references.

## Outcome and exit code

The JSON output and the private `<run-id>.json` record expose three fields separately:

- `investigationOutcome`: `complete`, `inconclusive` or null. A complete finding can establish invalidity or prior resolution.
- `terminationReason`: `normal`, `deadline`, `interrupted`, `repository-initialization-failure`, `context-loading-failure`, `model-refused` or `execution-failure`.
- `publication.status`: `published`, `not-published`, `publishing`, `conflict` or `failed`.

The record also carries `finalEndedAt`: the end fact saved atomically with the final outcome after the runner closed and the retained head was captured. It is not an outcome, not the actual process-stop time, and not a claim that cleanup or publication succeeded; `normal`, `deadline` and the other terminations are saved earlier or later without it. A record without it is unresolved ([issue-activity.md](issue-activity.md#explore)).

A normal end of an ordinary Explore also writes a `software-factory-explore-verdict` marker in the report comment; a deadline-terminated report shows `Verdict: none (partial)` and no marker.

Complete and inconclusive results exit 0 only with normal termination, successful publication and, for an architecture review, every candidate filed and the review issue closed. All other ends exit 1. Reports include the starting commit and the writer identity: the GitHub App's bot for every factory run; for an attended run outside the factory user, `FACTORY_WRITER_TOKEN` when supplied, otherwise the recorded operator `gh` fallback.

Run context, returned model output, prompt evidence and lifecycle diagnostics are retained privately beneath the state directory.

Each run also writes a private machine-readable run summary, `diagnostics/<run-id>/run-summary-<run-id>.json`, with one `explore` entry for the investigation ([coordinator README](../../coordinator/README.md)).

## Abandoning a stranded run

A crash can leave a run with `terminationReason` null and a stale lease. After inspecting and stopping any descendants and clearing the lease by hand only when safe, `node coordinator/cli.ts abandon` records the operator's decision locally ([how-to](../../coordinator/README.md#abandoning-a-stranded-execution)). It needs no label, issue association or GitHub credential and runs no model, reporter or publication.

- A null `terminationReason` becomes `interrupted`; every non-null reason (including `normal` saved before a crash during publication or cleanup, `deadline` and each failure) stays unchanged.
- One `operator-abandoned` event is appended to the record's optional `events` list with the reason, time, run identity, prior outcome, errors and publication status, and the operator's attestation and evidence reference. `endedAt` records that decision time. It is not when processes stopped, and does not claim successful publication or cleanup.
- Investigation history, the report or draft, publication state, errors, repositories and heads stay as saved. There is no investigation resume: a later investigation is a new run with a new id.
- A retained report can still be published with `explore publish`. That never restarts investigation or clears the abandonment.
- `status` shows the abandonment beside the original termination, publication state and the unproven process and cleanup state.

## Experimental evidence

The report records baseline commands and expected and observed behavior separately from each material modified condition. Experiments include inline commands, relevant changes or snippets (even when reverted), expected and observed results, and supplementary artifact references. Essential evidence stays readable in the issue comment. Missing material evidence and its effect on conclusions are explicit; missing or unsafe artifact references get an additional qualification from the host.

The investigator saves patches, relevant command output and useful artifacts before reverting, in `runtime/<run-id>/explore-evidence` within the private runtime mount. Saved state exposes `evidenceDirectory` and `experimentalEvidence`; the latter names the private JSON record of the starting commit, baseline, experiments and evidence limitations. They are kept outside the worktree, so they survive a failed setup's workspace discard, deadlines and publication failures, and completed records and retained files are owner-only. Only relative regular-file references within that directory are recognized; symlinks and paths outside it are disclosed as unavailable and never imported into a report. This is material evidence capture, not an exhaustive command recorder or verification of artifact contents or claims. Structured sections require usable text but cannot mechanically prove the model's evidence or conclusions.

## Drafts and deadline

At meaningful milestones the investigation saves standalone numbered JSON drafts under `runtime/<run-id>/explore-drafts` in the private state directory, using an atomic rename after each complete write. Draft reports use the same baseline and experiment fields as final reports.

At the deadline, investigation is aborted and its sandbox closed. When the investigation had already finished and the deadline passed during that close, its finished report is kept and published in the window below; no draft is read, `terminationReason` is `deadline`, and an architecture review files no candidate. Otherwise the latest usable draft is published prominently marked **PARTIAL - deadline-terminated**; malformed, incomplete or oversized drafts never replace an earlier usable draft. If none exists, a failure notice is published instead. No rescue investigation runs. The host gives this deadline publication a separate 30-second window with a fresh signal, including writer identity resolution. The saved `report` and `latestDraft` (when available) survive publication failure. Deadline termination always exits 1, even after successful publication, and never establishes a completed outcome. A deadline during an already-started final publication records its failure without attempting another write.

## Retry publication

```sh
node coordinator/cli.ts explore publish --repo /path/to/checkout --issue 133 --run-id explore-<saved-uuid> --state-dir /path/to/private-state
```

The command also files an architecture review's remaining [candidate issues](#candidate-issues) and [closes its review issue](#closing-the-review-issue), once the report is confirmed published, for a run that ended `normal` or one whose filing or closing the deadline or an interrupt cut off. A new issue or a close needs the saved writer identity, as a new comment does. Both share the retry's window.

Use the `runId` from the saved JSON and the same repository, issue and state directory. No model, runner or auth directory is needed, and the retained report is published verbatim. The command loads all comment pages and reconciles the stable run marker before attempting a write, including when an earlier write was accepted but its response was lost. A matching comment is confirmed without another write. Duplicate markers, a changed body, or a removed previously confirmed comment produce an explicit `conflict`; comments are never updated or overwritten. An edited earlier run does not block a fresh Explore invocation and its separate comment.

Writer identity is retained. A new write requires the same recorded credential mode and login; restore that identity if the command reports an identity change. Credentials stay host-side under the writer policy in [writer-identity.md](writer-identity.md). Reconciling an existing comment can use the current reader identity. Publication intent and attempt count are saved before each write. A retry has a 30-second host-side publication window and reuses the lease. Failures retain the report, identity and known comment ID. Investigation outcome and termination reason are preserved: publishing a deadline report still exits 1, while a normally completed investigation with confirmed publication and, for a review, every candidate filed and the issue closed exits 0.
