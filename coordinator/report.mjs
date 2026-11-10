// Terminal run reporting: deterministic report text plus an injected, fail-closed issue writer.
//
// The tracker transport is an injected `client` seam:
//   client.listComments(credential, repo, issue) -> [{ id, body }]
//   client.createComment(credential, repo, issue, body) -> { id }
// No production client exists yet (credential boundary, issue #1, is deferred). This module never
// shells out to `gh` and never reads ambient credentials.

export function reportMarker(taskId) {
  return `<!-- software-factory-run-report:${taskId} -->`;
}

// A missing credential fails closed unless the caller opts in with `allowGhFallback` (operator decision
// 2026-11-09: issue #1 deferred, so production wiring falls back to the current `gh` identity and records it).
export function createIssueReporter({ credential, client, allowGhFallback = false } = {}) {
  const valid = typeof credential === "string" && credential.trim().length > 0;
  if (!valid && !allowGhFallback) {
    throw new Error("Issue reporting requires an explicit scoped credential unless the gh fallback is explicitly allowed");
  }
  if (!client || typeof client.listComments !== "function" || typeof client.createComment !== "function") {
    throw new Error("Issue reporting requires an injected tracker client with listComments and createComment");
  }
  return {
    async publish({ repo, issue, taskId, body }) {
      const marker = reportMarker(taskId);
      const existing = (await client.listComments(credential, repo, issue)).find((comment) => comment.body?.includes(marker));
      if (existing) return { status: "already-published", commentId: existing.id };
      const created = await client.createComment(credential, repo, issue, body);
      return { status: "published", commentId: created?.id ?? null };
    },
  };
}

// Publishes at most one report for an ended run; failures are recorded, never thrown.
export async function reportRun({ report, state }) {
  try {
    const body = buildRunReport(state);
    const outcome = await report.reporter.publish({ repo: report.repo, issue: report.issue, taskId: state.taskId, body });
    return { ...outcome, at: new Date().toISOString() };
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error), at: new Date().toISOString() };
  }
}

export function buildRunReport(state) {
  const technical = state.status === "failed";
  const model = state.implementationReport ?? {};
  const lines = [reportMarker(state.taskId), "", `## Factory run ${state.taskId}: ${state.status}`, ""];

  if (technical) {
    lines.push(`This was a technical failure, not a product question: ${state.error ?? "no error was recorded"}`);
  } else if (state.status === "needs-human") {
    lines.push("This run stopped on a product question that needs a human decision.");
    if (model.edited) lines.push("Edits were made before the run stopped.");
    if (model.blocker) lines.push("", `Blocker: ${model.blocker}`);
    if (state.questions?.length) lines.push("", "Questions:", ...state.questions.map((question) => `- ${question}`));
  } else if (state.status === "checks-failed") {
    lines.push(state.failedStage === "final-checks"
      ? "The final checks, run after the independent review, did not pass. The pull request stayed draft."
      : "Implementation checks did not pass.");
  } else if (state.status === "human-review") {
    lines.push("The run finished and is ready for human review.");
  }

  lines.push("", "### Summary", "", model.summary ?? "No summary was provided by the run.");
  if (model.choices?.length) lines.push("", "Choices made:", ...model.choices.map((choice) => `- ${choice}`));
  if (state.findings?.length) lines.push("", "Findings:", ...state.findings.map((finding) => `- ${finding}`));

  lines.push("", "### Verified facts", "");
  if (state.writerIdentity) lines.push(`- ${describeWriterIdentity(state.writerIdentity)}`);
  if (state.startingCommit) lines.push(`- Starting commit: ${state.startingCommit}`);
  if (state.currentHead && state.currentHead !== state.startingCommit) lines.push(`- Result commit: ${state.currentHead}`);
  const { branch, pullRequest } = state.publication ?? {};
  if (branch) lines.push(`- Branch: ${branch}`);
  if (pullRequest) lines.push(`- Pull request: ${pullRequest.url ?? pullRequest.number}`);
  const check = state.checkAttempts?.at(-1);
  if (check) lines.push(`- Checks ${check.result === "passed" ? "passed" : check.result} for commit ${check.head}`);
  const review = [...(state.history ?? [])].reverse().find((entry) => entry.phase === "review" && entry.status === "completed");
  if (review) lines.push(`- Review ${review.result.result} commit ${review.result.reviewedHead}`);

  lines.push("", "### Phases recorded", "");
  for (const entry of state.history ?? []) {
    lines.push(`- ${entry.phase}: ${entry.status}${entry.error ? ` (${entry.error})` : ""}`);
  }
  if (!state.history?.length) lines.push("- none");
  return `${lines.join("\n")}\n`;
}

function describeWriterIdentity(identity) {
  const login = identity.login ? `current gh login: ${identity.login}` : "gh login not resolved";
  if (identity.mode === "explicit-credential") {
    return `Writer identity: explicit scoped credential (${identity.login ? `gh login: ${identity.login}` : login})`;
  }
  return `Writer identity: gh fallback (${login})`;
}
