// Test-only: a Source repository's Actions policies as the operator's gh reads them, for the gh fake that
// `onboard-fixture.ts` builds. The shapes follow dk_results' policy as GitHub returned it on 2026-12-04.

// The operator as the operator's gh reports it (`gh api user`).
export const OPERATOR = { id: 5550001, login: "relomy" };
// The fake App's installation (`coordinator/github-app-fake.ts`), spelled out, not imported.
export const INSTALLATION_ID = 4242;

export type ActionsPolicy = ReturnType<typeof actionsPolicy>;

// One policy's own fields: a workflow-path condition, an actor rule and an event rule. Omitted rules are absent.
export function actionsPolicy({
  id = 20712,
  enforcement = "active",
  include = [".github/workflows/factory-dispatch.yml"],
  exclude = [] as string[],
  events,
  actors,
}: {
  id?: number;
  enforcement?: string;
  include?: string[];
  exclude?: string[];
  events?: string[];
  actors?: { id: number; type: string }[];
}) {
  return {
    id,
    name: `policy ${id}`,
    enforcement,
    conditions: { workflow_path: { include, exclude } },
    rules: [
      ...(actors
        ? [
            {
              type: "restrict_actions_actors",
              parameters: { allowed_actors: actors },
            },
          ]
        : []),
      ...(events
        ? [
            {
              type: "restrict_action_events",
              parameters: { allowed_events: events },
            },
          ]
        : []),
    ],
  };
}

// The policies endpoints of `repository`: the list (summaries without conditions or rules, one page as `--slurp`
// gives it) and one policy by id, each with the fields GitHub adds.
export function policiesHandler({
  repository,
  policies,
  refuse,
  httpError,
}: {
  repository: string;
  policies: ActionsPolicy[];
  refuse: (args: string[]) => boolean;
  httpError: (status: number, message: string) => Error;
}) {
  const summary = ({ id, name, enforcement }: ActionsPolicy) => ({
    id,
    name,
    target: "actions",
    source_type: "Repository",
    source: repository,
    enforcement,
    node_id: `policy-node-${id}`,
    _links: {
      self: {
        href: `https://api.github.com/repos/${repository}/actions/policies/${id}`,
      },
      html: {
        href: `https://github.com/${repository}/settings/actions/rules/${id}`,
      },
    },
  });
  let nextId = 30000;
  return (args: string[], { input }: { input?: string } = {}) => {
    if (refuse(args)) return httpError(403, "Resource not accessible");
    // A create: the policy is listed from the next read on, as GitHub does.
    if (args.includes("POST")) {
      const body = JSON.parse(input ?? "{}") as Omit<ActionsPolicy, "id">;
      // GitHub's answer on 2026-12-22 to a workflow_path that lacks its include or exclude array.
      const path: { include?: unknown; exclude?: unknown } | undefined =
        body.conditions?.workflow_path;
      if (!Array.isArray(path?.include) || !Array.isArray(path?.exclude))
        return httpError(
          422,
          "Invalid property /conditions: data matches no possible input.",
        );
      policies.push({ ...body, id: nextId++ });
      return { id: nextId - 1 };
    }
    const id = /\/actions\/policies\/(\d+)$/u.exec(args[1] ?? "")?.[1];
    if (id === undefined)
      return [
        { total_count: policies.length, policies: policies.map(summary) },
      ];
    const policy = policies.find((candidate) => String(candidate.id) === id);
    return policy
      ? { ...summary(policy), ...policy }
      : httpError(404, "Not Found");
  };
}
