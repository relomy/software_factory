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
  await status(
    api,
    request,
    request.result === "success" ? "success" : "failure",
    request.result === "success"
      ? "Hosted formatting and tests passed"
      : "Hosted validation failed or was interrupted"
  );
}

// Only GitHub API metadata crosses from the untrusted run into this writer.
// No artifacts, outputs, caches or scripts from that run are consumed.
export async function reportRoutineValidation(api, request) {
  const scope = { owner: request.owner, repo: request.repo };
  const { data: workflow } = await api.actions.getWorkflow({
    ...scope,
    workflow_id: "ci.yml",
  });
  const { data: run } = await api.actions.getWorkflowRun({
    ...scope,
    run_id: request.run,
  });
  if (
    run.workflow_id !== workflow.id ||
    !["pull_request", "push"].includes(run.event)
  )
    return;
  const {
    data: { jobs },
  } = await api.actions.listJobsForWorkflowRun({
    ...scope,
    run_id: request.run,
    per_page: 100,
  });
  const checks = jobs.find((job) => job.name === "Formatting and tests");
  if (!checks || checks.conclusion === "skipped" || !checks.conclusion) return;
  const state =
    checks.conclusion === "success" && run.conclusion === "success"
      ? "success"
      : "failure";
  if (run.event === "push") {
    if (run.head_branch !== "main") return;
    await status(
      api,
      { ...scope, sha: run.head_sha, url: run.html_url },
      state,
      "Main formatting and tests: " + state
    );
    return;
  }
  const associations = run.pull_requests.length
    ? run.pull_requests
    : (
        await api.repos.listPullRequestsAssociatedWithCommit({
          ...scope,
          commit_sha: run.head_sha,
          per_page: 100,
        })
      ).data;
  for (const ref of associations) {
    if (ref.head.sha !== run.head_sha) continue;
    const { data: pr } = await api.pulls.get({
      ...scope,
      pull_number: ref.number,
    });
    if (
      pr.state !== "open" ||
      pr.head.sha !== ref.head.sha ||
      pr.base.repo.full_name !== `${scope.owner}/${scope.repo}`
    )
      continue;
    await status(
      api,
      { ...scope, sha: ref.head.sha, url: run.html_url },
      state,
      "PR formatting and tests: " + state
    );
  }
}
