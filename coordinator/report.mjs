// Terminal run reporting: deterministic report text plus an injected, fail-closed issue writer.
//
// The tracker transport is an injected `client` seam, already bound to its repository and credential:
//   client.listComments(issue) -> [{ id, body }]
//   client.createComment(issue, body) -> { id }
//   client.updateComment(issue, id, body) -> { id }
// The reporter itself only enforces the writer-credential policy (credential.ts); it never shells out to
// `gh` and never reads ambient credentials.
import { requireWriterCredential } from "./credential.ts";
import {
  savedCommitCommands,
  unreadableReviewNote,
} from "./ended-run-text.mjs";
import { fenceFor, findByMarker, neutralizeMarkers } from "./markers.mjs";
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { describeSandcastleIgnore } from "./sandcastle-ignore.mjs";
import { RUN_UUID, TASK_ID } from "./execution-run.mjs";
import { retryReportLines } from "./retry-text.mjs";
import { errorExcerpt } from "./error-output.mjs";

export const REPORT_MARKER_PREFIX = "software-factory-run-report:";

export function reportMarker(taskId, runId) {
  return `<!-- ${REPORT_MARKER_PREFIX}${taskId}${runId ? `:${runId}` : ""} -->`;
}

function reportRunId(state) {
  if (!state.retryOf) return undefined;
  // Recovery links its own diagnostics after the retry's initial execution.
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const firstLink = (Array.isArray(state.events) ? state.events : []).find(
    (event) => event?.type === "diagnostics-linked"
  );
  const [runId] = ids;
  if (
    typeof runId !== "string" ||
    !RUN_UUID.test(runId) ||
    firstLink?.runId !== runId ||
    runId === state.retryOf.runId ||
    ids.indexOf(runId) !== ids.lastIndexOf(runId) ||
    typeof state.taskId !== "string" ||
    !TASK_ID.test(state.taskId)
  )
    throw new Error("Retry report requires its run identity");
  return runId;
}

export function createIssueReporter({
  credential,
  client,
  allowGhFallback = false,
} = {}) {
  requireWriterCredential(credential, { allowGhFallback });
  if (
    !client ||
    typeof client.listComments !== "function" ||
    typeof client.createComment !== "function"
  ) {
    throw new Error(
      "Issue reporting requires an injected tracker client with listComments and createComment"
    );
  }
  return {
    async publish({ issue, taskId, runId, body }) {
      const existing = findByMarker(
        await client.listComments(issue),
        reportMarker(taskId, runId)
      );
      if (existing) {
        if (existing.body === body)
          return { status: "already-current", commentId: existing.id };
        if (typeof client.updateComment !== "function")
          throw new Error(
            "Issue reporting requires tracker comment updates to reconcile an existing report"
          );
        const updated = await client.updateComment(issue, existing.id, body);
        return { status: "updated", commentId: updated?.id ?? existing.id };
      }
      const created = await client.createComment(issue, body);
      return { status: "published", commentId: created?.id ?? null };
    },
  };
}

// Publishes at most one report for an ended run; failures are recorded, never thrown.
export async function reportRun({ report, state }) {
  try {
    const runId = reportRunId(state);
    const body = renderRunReport(state, reportMarker(state.taskId, runId));
    // Without writers nothing is published: the report is kept in state and printed by the CLI.
    if (report.local)
      return { status: "not-published", body, at: new Date().toISOString() };
    const outcome = await report.reporter.publish({
      issue: report.issue,
      taskId: state.taskId,
      ...(runId ? { runId } : {}),
      body,
    });
    return { ...outcome, at: new Date().toISOString() };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    };
  }
}

export function buildRunReport(state) {
  return renderRunReport(state, reportMarker(state.taskId, reportRunId(state)));
}

function renderRunReport(state, marker) {
  if (state.publicationNeedsAttention && state.status !== "human-review")
    return [
      marker,
      "",
      ...retryReportLines(state),
      `## Factory run ${state.taskId}: ${state.status}`,
      "",
      "Implementation publication requires operator attention. See the Actions job summary for the outcome and next steps.",
      "",
    ].join("\n");
  const technical = state.status === "failed";
  const model = state.implementationReport ?? {};
  const lines = [
    marker,
    "",
    ...retryReportLines(state),
    `## Factory run ${state.taskId}: ${state.status}`,
    "",
    ...(state.executionConfig?.modelSelection
      ? [
          `Requested model: ${state.executionConfig.modelSelection.provider} / ${state.executionConfig.modelSelection.model}`,
          `Resolved model observations: ${JSON.stringify((state.history ?? []).some((entry) => entry.modelObservations?.length) ? state.history.flatMap((entry) => entry.modelObservations ?? []) : "unknown")}`,
          "",
        ]
      : []),
  ];

  if (state.hookBypass?.detected) {
    lines.push(
      "This run stopped on a contract violation: a hook bypass was detected. The repository's own commit hooks reject a commit the model made, so a safety check was skipped and a human must judge the result.",
      "",
      "Hook bypass evidence:",
      ...state.hookBypass.evidence.map((item) => `- ${item}`)
    );
  } else if (technical) {
    // The error can carry model output, so it is untrusted: marker-neutralized, bounded after that, and fenced.
    const error = errorExcerpt(
      neutralizeMarkers(String(state.error ?? "no error was recorded"))
    );
    const fence = fenceFor(error);
    lines.push(
      "This was a technical failure, not a product question. The error, as recorded:",
      "",
      fence,
      error,
      fence
    );
  } else if (
    state.status === "needs-human" &&
    state.reasonKind === "invalid-pr-text"
  ) {
    lines.push(
      "The reviewer's commit changed the pull request, but the pull request body it returned was missing or unusable.",
      `Detail: ${state.reason ?? "no detail was recorded"}`,
      "Nothing was published for that commit."
    );
  } else if (
    state.status === "needs-human" &&
    state.reasonKind === "invalid-result"
  ) {
    lines.push(...invalidResultLines(state));
  } else if (state.status === "needs-human") {
    lines.push(
      "This run stopped on a product question that needs a human decision."
    );
    if (model.edited) lines.push("Edits were made before the run stopped.");
    if (model.blocker) lines.push("", `Blocker: ${model.blocker}`);
    if (state.questions?.length)
      lines.push(
        "",
        "Questions:",
        ...state.questions.map((question) => `- ${question}`)
      );
  } else if (state.status === "checks-failed" && state.setupFailure) {
    lines.push(...setupFailureLines(state.setupFailure));
  } else if (state.status === "checks-failed") {
    // Only a pull request recorded as draft is said to have stayed draft; a ready one (--review-pr) was
    // left as it was, so the report says only that the review was not completed.
    const consequence =
      state.publication?.pullRequest?.draft === true
        ? "The pull request stayed draft."
        : "The review was not completed.";
    lines.push(
      state.failedStage === "final-checks"
        ? `The final checks, run after the independent review, did not pass. ${consequence}`
        : "Implementation checks did not pass."
    );
    lines.push(...mainAlreadyRedLines(state));
  } else if (state.status === "human-review" && state.unreadableReview) {
    lines.push(...unreadableReviewLines(state));
  } else if (state.status === "human-review" && state.publicationRecovered) {
    lines.push(
      "Publication recovered at the retained commit. Request Review on the pull request to continue."
    );
  } else if (state.status === "human-review") {
    lines.push("The run finished and is ready for human review.");
  }

  lines.push(
    "",
    "### Summary",
    "",
    ...(model.summary ? ["Model-reported summary (unverified).", ""] : []),
    model.summary ??
      (state.reasonKind === "invalid-result"
        ? "No summary is available: the model's result report was unusable."
        : "No summary was provided by the run.")
  );
  if (model.choices?.length)
    lines.push(
      "",
      "Choices made:",
      ...model.choices.map((choice) => `- ${choice}`)
    );
  if (model.diffSummary)
    lines.push(
      "",
      "Uncommitted edits left in the worktree:",
      "",
      "```",
      model.diffSummary,
      "```"
    );
  if (state.sourceGitChanges?.length)
    lines.push(
      "",
      "Source repository git changes made during a model phase (not restored):",
      "",
      ...state.sourceGitChanges.map((change) => `- ${change}`)
    );
  if (state.sourceGitDiff) {
    const { path, lines: total } = state.sourceGitDiff;
    const hidden = total - (state.sourceGitChanges?.length ?? 0);
    lines.push(
      "",
      `${hidden > 0 ? `... ${hidden} more lines. ` : ""}Full diff (${total} lines) is in the run evidence: ${path}`
    );
  }
  if (state.sourceGitInformational?.length)
    lines.push(
      "",
      "Remote-tracking refs changed in the source repository (informational, e.g. a fetch):",
      "",
      ...state.sourceGitInformational.map((change) => `- ${change}`)
    );
  if (state.sandboxHooks?.outcome === "unavailable")
    lines.push("", describeSandboxHooks(state.sandboxHooks));
  if (state.sandcastleIgnore?.outcome === "present-incomplete")
    lines.push("", describeSandcastleIgnore(state.sandcastleIgnore));
  if (state.findings?.length)
    lines.push(
      "",
      "Findings:",
      ...state.findings.map((finding) => `- ${finding}`)
    );

  lines.push("", "### Verified facts", "");
  if (state.writerIdentity)
    lines.push(`- ${describeWriterIdentity(state.writerIdentity)}`);
  if (state.startingCommit)
    lines.push(`- Starting commit: ${state.startingCommit}`);
  const commits = taskCommits(state);
  lines.push(...commits.lines);
  if (state.currentHead && state.currentHead !== state.startingCommit)
    lines.push(`- Result commit: ${state.currentHead}`);
  // The branch the model worked on (Sandcastle runs only), at the last commit a phase made; the publication
  // branch below is a different ref.
  const taskBranch =
    state.executionConfig?.runner === "sandcastle"
      ? state.executionConfig.branch
      : null;
  if (taskBranch)
    lines.push(
      `- Task branch: ${taskBranch}${commits.head ? ` at ${commits.head}` : ""}`
    );
  if (state.sandboxHooks && state.sandboxHooks.outcome !== "unavailable")
    lines.push(`- ${describeSandboxHooks(state.sandboxHooks)}`);
  if (
    state.sandcastleIgnore &&
    state.sandcastleIgnore.outcome !== "present-incomplete"
  )
    lines.push(`- ${describeSandcastleIgnore(state.sandcastleIgnore)}`);
  for (const { commit, paths } of state.hookBypass?.hookChanges ?? [])
    lines.push(`- Hook files changed in ${commit}: ${paths.join(", ")}`);
  const { branch, pullRequest } = state.publication ?? {};
  if (branch) lines.push(`- Branch: ${branch}`);
  if (pullRequest)
    lines.push(`- Pull request: ${pullRequest.url ?? pullRequest.number}`);
  const check = state.checkAttempts?.at(-1);
  if (check) {
    const previous =
      check.attempt > 1
        ? [...(state.checkAttempts ?? [])]
            .reverse()
            .find((attempt) => attempt.attempt === check.attempt - 1)
        : undefined;
    let attemptNote = "";
    if (check.attempt !== undefined) {
      const reviewCommit = state.reviewedHeads?.some(
        (review) =>
          review.head === previous?.head &&
          review.resultHead === check.head &&
          review.head !== review.resultHead
      );
      if (previous?.result === "passed" && previous.head !== check.head) {
        const reason = reviewCommit
          ? "re-checked after review commit"
          : "re-checked";
        attemptNote = ` (${reason}; attempt ${previous.attempt} passed on ${previous.head})`;
      } else if (previous?.result === "failed")
        attemptNote = ` (coordinator check attempt ${check.attempt}, after failed attempt ${previous.attempt})`;
      else if (previous)
        attemptNote = ` (coordinator check attempt ${check.attempt}, after attempt ${previous.attempt} ${previous.result} on ${previous.head})`;
      else attemptNote = ` (coordinator check attempt ${check.attempt})`;
    }
    lines.push(
      `- Checks ${check.result === "passed" ? "passed" : check.result} for commit ${check.head}${attemptNote}`
    );
  } else lines.push("- Checks were not run.");
  // Attribution comes from re-running the checks on the starting commit, never from the model's text.
  for (const attempt of state.checkAttempts ?? [])
    for (const {
      check: checkResult,
      attribution,
      reason,
      evidence,
    } of attempt.attribution ?? [])
      lines.push(
        attribution === "unknown"
          ? `- Failing check ${checkResult}: unknown at commit ${attempt.head}${unknownReasonText(reason, evidence)}`
          : `- Failing check ${checkResult}: ${attribution} at commit ${attempt.head} (verified by re-running the checks on the starting commit${attribution === "pre-existing" ? "; not corrected" : ""})`
      );
  const review = [...(state.history ?? [])]
    .reverse()
    .find((entry) => entry.phase === "review" && entry.status === "completed");
  if (review)
    lines.push(
      `- Review ${review.result.result} commit ${review.result.reviewedHead}`
    );

  lines.push("", "### Phases recorded", "");
  for (const entry of state.history ?? []) {
    lines.push(
      `- ${entry.phase}: ${entry.status}${entry.error ? ` (${entry.error})` : ""}`
    );
    if (entry.continuation)
      lines.push(
        `  - The model was resumed once after ${continuationCause(entry.continuation.kind)} (${entry.continuation.reason}).`
      );
  }
  if (!state.history?.length) lines.push("- none");
  return `${lines.join("\n")}\n`;
}

// The phase whose `<factory-result>` block was still invalid after the resume, as the engine recorded it.
function invalidResultEntry(state) {
  return [...(state.history ?? [])]
    .reverse()
    .find((item) => item.status === "invalid-result");
}

// A turn's position among all recorded turns, not among those that left evidence.
function turnLabel(index, total) {
  if (total <= 1) return "turn";
  return index === 0 ? "first turn" : "resumed turn";
}

// The error, every raw block (fenced longer than any backtick run inside it) and the evidence paths of an unusable
// result. The raw text is evidence for the human only: nothing in it is used. Both are untrusted text in a comment
// body, so each is marker-neutralized (see `neutralizeMarkers`).
function rawResultLines({ error, blocks, turns }) {
  const lines = [`Error: ${neutralizeMarkers(error)}`];
  blocks.forEach((rawBlock, index) => {
    const block = neutralizeMarkers(rawBlock);
    const fence = fenceFor(block);
    lines.push(
      "",
      blocks.length > 1
        ? `Raw block ${index + 1} of ${blocks.length}:`
        : "Raw block:",
      "",
      fence,
      block,
      fence
    );
  });
  lines.push(
    "",
    "Evidence (relative to the state directory):",
    ...turns
      .map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => turn.evidence)
      .map(
        ({ turn, index }) =>
          `- ${turnLabel(index, turns.length)}: ${turn.evidence}`
      ),
    ""
  );
  return lines;
}

// A review whose result was unreadable and left no reviewer commit: the factory finished its own steps, so the run
// is `human-review`, but only the structured verdict is missing and the pull request was not marked ready.
function unreadableReviewLines(state) {
  return [
    unreadableReviewNote(state),
    "",
    ...rawResultLines(invalidResultEntry(state).invalidResult),
  ];
}

// An implementation, correction or review phase whose `<factory-result>` block was still invalid after the resume.
// The summary, the choices and the head come from elsewhere (git, the checks): never from the damaged text.
function invalidResultLines(state) {
  const entry = invalidResultEntry(state);
  const lines = [
    `This run stopped because the model's result report was unusable and nothing from it was used. The coordinator did not judge the model's code from it; it kept only what git and its own checks show. The ${entry.phase} phase's <factory-result> block was still invalid after the one resume.`,
    "",
    ...rawResultLines(entry.invalidResult),
  ];
  const head = entry.modelWork?.head;
  if (!head) {
    lines.push(
      "The model's head did not move, so there is nothing to check or preserve."
    );
    return lines;
  }
  lines.push(
    entry.phase === "review"
      ? `The reviewer left commit ${head} on the local task branch. No final checks ran on it, and nothing was pushed or published.`
      : entry.checksError
        ? `The model left commit ${head} on the local task branch. The configured checks could not complete on it (${neutralizeMarkers(entry.checksError)}), so nothing is known about whether it passes. Nothing was pushed or published.`
        : `The model left commit ${head} on the local task branch. The configured checks ran on it, once, with no correction. Nothing was pushed or published.`
  );
  if (entry.commits?.length)
    lines.push(
      "",
      `The ${entry.phase} phase made ${entry.commits.length} ${entry.commits.length === 1 ? "commit" : "commits"}: ${entry.commits.map(({ sha }) => sha).join(", ")}.`
    );
  if (entry.phase === "review") lines.push(...reviewEndLines(state));
  const { repositoryPath, branch, runner } = state.executionConfig ?? {};
  if (head === state.publication?.commit) {
    lines.push("", "That commit is already on the remote.");
  } else if (runner === "sandcastle" && repositoryPath && branch) {
    // The reviewer's commit sits on the published head, so it goes to the pull request's own branch.
    const commands = savedCommitCommands(state, {
      repositoryPath,
      branch,
      pushBranch: state.publication?.branch,
    });
    lines.push(
      "",
      "Keep the commit on a local branch first (the cleanup deletes the task branch):",
      "",
      "```",
      commands.preserve,
      "```",
      "",
      "Then, to publish it, push it deliberately (the coordinator never does):",
      "",
      "```",
      commands.push,
      "```"
    );
  }
  return lines;
}

// What a review end that did not complete left on the pull request.
function reviewEndLines(state) {
  const { comment } = state.unreadableReview ?? {};
  if (!state.publication?.pullRequest)
    return ["No pull request exists, so no comment was posted."];
  return [
    "The pull request was left as it was: not edited, not marked ready, and with no usual review comment.",
    comment?.status === "posted"
      ? "The raw block was posted on the pull request as a comment."
      : `The raw block could not be posted on the pull request as a comment (${comment?.error ?? "no comment was written"}).`,
  ];
}

// What the model's first turn lacked: no block at all, or a block whose content could not be used.
function continuationCause(kind) {
  return kind === "invalid"
    ? "its <factory-result> block could not be used"
    : "its turn had no <factory-result> block";
}

// What follows a commit of a phase that did not complete, by the phase's recorded status.
const PHASE_END_NOTES = {
  failed: " (the phase then failed)",
  "invalid-result": " (its result report was then unusable)",
};

const COMMIT_LABELS = {
  implementation: "Implementation",
  correction: "Correction",
  review: "Reviewer",
};

// Every commit the run's phases made, in order, from the recorded phase results, and the last of them. A reviewer
// commit is a review result head that differs from the head the review looked at (an unchanged head is recorded
// for writers-on runs too). A phase that failed after the model committed (the source git guard fires after the
// model finished) keeps that work as `modelWork`; it is reported as a commit of that phase.
function taskCommits(state) {
  const lines = [];
  let head = state.startingCommit;
  let last;
  for (const { phase, status, result, modelWork } of state.history ?? []) {
    const label = COMMIT_LABELS[phase];
    const recorded = status === "completed" ? result : modelWork;
    if (!label || !recorded?.head) continue;
    if (phase === "review" && recorded.head === (recorded.reviewedHead ?? head))
      continue;
    lines.push(
      `- ${label} commit: ${recorded.head}${PHASE_END_NOTES[status] ?? ""}`
    );
    head = recorded.head;
    last = recorded.head;
  }
  return { lines, head: last };
}

// Why an `unknown` failure has no baseline, in plain words with the evidence (recorded by check-attribution.mjs).
// Empty for a state recorded before reasons existed. It never claims the starting commit is red: unknown means no
// check result on it says anything.
function unknownReasonText(reason, evidence) {
  const short = String(evidence?.commit ?? "").slice(0, 7);
  switch (reason) {
    case "baseline-setup-failed": {
      const how =
        evidence.timedOutAfterMs === undefined
          ? evidence.exitCode === undefined
            ? "failed"
            : `exited ${evidence.exitCode}`
          : `timed out after ${evidence.timedOutAfterMs}ms`;
      return `: setup failed on ${short} (\`${evidence.command}\` ${how}), so no check ran on the starting commit`;
    }
    case "baseline-error":
      return `: the re-run on the starting commit ${short} failed to complete (${evidence.message})`;
    case "baseline-question":
      return `: the re-run on the starting commit ${short} asked a question instead of finishing`;
    case "no-baseline":
      return `: the head is the starting commit ${short}, so there is no baseline to compare with`;
    default:
      return "";
  }
}

// Every remaining failure fails on the starting commit too, so the run is blocked by a red main, not by its
// own change. Name-level attribution can hide a new break inside an already-failing check, so it is not
// published or corrected.
function mainAlreadyRedLines(state) {
  const attribution = state.checkAttempts?.at(-1)?.attribution ?? [];
  const preExisting = attribution.filter(
    (a) => a.attribution === "pre-existing"
  );
  if (preExisting.length === 0 || preExisting.length !== attribution.length)
    return [];
  const names = (state.baselineChecks?.findings ?? []).length
    ? state.baselineChecks.findings
    : preExisting.map(({ check }) => check);
  return [
    "",
    `Main is already red: ${[...new Set(preExisting.map(({ check }) => check))].join(", ")} fails on the starting commit ${state.startingCommit}, so these failures are not caused by this run.`,
    "",
    "Failing on the starting commit:",
    ...names.map((name) => `- ${name}`),
    "",
    state.publication?.branch
      ? "Fix main, then re-run."
      : "No changes were published. Fix main, then re-run.",
  ];
}

function setupFailureLines(failure) {
  const { command, exitCode, timedOut, output, commit, hint } = failure;
  const intro =
    "The repository's setup did not complete in the model sandbox. The model was not invoked.";
  const outcome = timedOut ? "timed out" : `exit code ${exitCode}`;
  const headline = `Failing setup command: \`${command}\` (${outcome})`;
  if (hint)
    return [
      `${intro}\n\n${headline}\n\n${hint}\n\nNo changes were published. Check dependency access, then retry.`,
    ];
  const baseline = `Main is already red: setup fails on the starting commit ${commit}, so this failure is not caused by this run.`;
  const lines = [intro, "", baseline, "", headline, ""];
  if (output) lines.push("Output (tail):", "", "```", output, "```", "");
  else if (timedOut)
    lines.push("No output was captured before the time limit.", "");
  return [...lines, "No changes were published. Fix main, then re-run."];
}

function describeWriterIdentity(identity) {
  if (identity.mode === "none")
    return "Writer identity: none (--no-writers; no GitHub writes were made)";
  const login = identity.login
    ? `current gh login: ${identity.login}`
    : "gh login not resolved";
  if (identity.mode === "explicit-credential") {
    return `Writer identity: explicit scoped credential (${identity.login ? `gh login: ${identity.login}` : login})`;
  }
  return `Writer identity: gh fallback (${login})`;
}
