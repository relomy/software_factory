async function status(api, request, state, description) {
  await api.repos.createCommitStatus({
    owner: request.owner,
    repo: request.repo,
    sha: request.sha,
    context: "CI validation",
    state,
    description,
    target_url: request.url,
  });
}

async function requireCurrentRequest(api, request) {
  const { data: statuses } = await api.repos.listCommitStatusesForRef({
    owner: request.owner,
    repo: request.repo,
    ref: request.sha,
    per_page: 100,
  });
  const latest = statuses.find((s) => s.context === "CI validation");
  if (
    !latest ||
    latest.state !== "pending" ||
    latest.target_url !== request.url
  )
    throw new Error("Validation request was superseded");
}

async function currentFork(api, request) {
  if (
    !/^[1-9][0-9]*$/.test(String(request.pr)) ||
    !/^[a-f0-9]{40}$/.test(request.sha)
  ) {
    throw new Error("Supply a PR number and full lowercase head SHA");
  }
  const { data: pr } = await api.pulls.get({
    owner: request.owner,
    repo: request.repo,
    pull_number: Number(request.pr),
  });
  if (pr.head.sha !== request.sha)
    throw new Error("PR head changed; request its current SHA");
  if (
    pr.state !== "open" ||
    !pr.head.repo ||
    pr.head.repo.full_name === `${request.owner}/${request.repo}` ||
    pr.base.repo.full_name !== `${request.owner}/${request.repo}`
  ) {
    throw new Error("Validation requires an open fork PR in this repository");
  }
  return pr;
}

export async function prepareForkValidation(api, request) {
  const pr = await currentFork(api, request);
  await status(
    api,
    request,
    "pending",
    "Explicit hosted fork validation requested"
  );
  return {
    pr: Number(request.pr),
    sha: pr.head.sha,
  };
}

export async function finishForkValidation(api, request) {
  await currentFork(api, request);
  await requireCurrentRequest(api, request);
  await status(
    api,
    request,
    request.result === "success" ? "success" : "failure",
    request.result === "success"
      ? "Hosted formatting and tests passed"
      : "Hosted validation failed or was interrupted"
  );
}

// The source run is a request, never evidence of validation. These functions
// are called only by the default-branch workflow, around its own tests job.
async function routineRevision(api, request) {
  const scope = { owner: request.owner, repo: request.repo };
  const { data: workflow } = await api.actions.getWorkflow({
    ...scope,
    workflow_id: "ci.yml",
  });
  const { data: run } = await api.actions.getWorkflowRun({
    ...scope,
    run_id: request.run,
  });
  if (run.workflow_id !== workflow.id || !/^[a-f0-9]{40}$/.test(run.head_sha))
    throw new Error("Unrelated CI request");
  if (run.event === "push" && run.head_branch === "main")
    return { sha: run.head_sha, pr: "" };
  if (run.event !== "pull_request")
    throw new Error("Not an automatic CI request");
  const refs = run.pull_requests.length
    ? run.pull_requests
    : (
        await api.repos.listPullRequestsAssociatedWithCommit({
          ...scope,
          commit_sha: run.head_sha,
          per_page: 100,
        })
      ).data;
  for (const ref of refs) {
    const { data: pr } = await api.pulls.get({
      ...scope,
      pull_number: ref.number,
    });
    if (
      pr.state === "open" &&
      ref.head.sha === run.head_sha &&
      pr.head.sha === run.head_sha &&
      pr.head.repo?.full_name === run.head_repository?.full_name &&
      pr.base.repo.full_name === `${scope.owner}/${scope.repo}`
    )
      return { sha: run.head_sha, pr: ref.number };
  }
  throw new Error("CI request has no current open PR revision");
}

export async function prepareRoutineValidation(api, request) {
  const revision = await routineRevision(api, request);
  await status(
    api,
    { ...request, sha: revision.sha },
    "pending",
    "Trusted formatting and tests requested"
  );
  return revision;
}

export async function finishRoutineValidation(api, request) {
  const revision = await routineRevision(api, request);
  if (revision.sha !== request.sha)
    throw new Error("Validation revision changed");
  await requireCurrentRequest(api, request);
  await status(
    api,
    request,
    request.result === "success" ? "success" : "failure",
    request.result === "success"
      ? "Trusted formatting and tests passed"
      : "Trusted validation failed or was interrupted"
  );
}
