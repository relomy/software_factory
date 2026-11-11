export async function selectSmoke(api, request, config) {
  if (!config.enabled) return null;
  if (
    !Number.isSafeInteger(config.pr) ||
    config.pr < 1 ||
    !/^[a-f0-9]{40}$/.test(config.sha)
  )
    throw new Error("Invalid smoke allowlist");
  const scope = { owner: request.owner, repo: request.repo };
  const name = `${request.owner}/${request.repo}`;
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
    run.event !== "pull_request" ||
    run.head_sha !== config.sha ||
    run.head_repository?.full_name !== name
  )
    throw new Error("Untrusted smoke request");
  const refs =
    Array.isArray(run.pull_requests) && run.pull_requests.length === 0
      ? (
          await api.repos.listPullRequestsAssociatedWithCommit({
            ...scope,
            commit_sha: config.sha,
            per_page: 100,
          })
        ).data
      : run.pull_requests;
  if (
    !Array.isArray(refs) ||
    refs.length !== 1 ||
    refs[0].number !== config.pr ||
    refs[0].head?.sha !== config.sha
  )
    throw new Error("Ambiguous smoke association");
  const { data: pr } = await api.pulls.get({
    ...scope,
    pull_number: config.pr,
  });
  if (
    pr.state !== "open" ||
    pr.head.sha !== config.sha ||
    pr.head.repo?.full_name !== name ||
    pr.base.repo?.full_name !== name
  )
    throw new Error("Smoke PR changed or is not trusted");
  return config.sha;
}
