// The Actions policy piece of the onboarding command, private to `scripts/onboard.ts`. Check only: the operator's gh
// reads the repository's Actions policies (`GET /repos/{owner}/{repo}/actions/policies`, then each active one by id,
// since the list omits rules) and the piece is blocked when an active policy that targets the forwarder refuses one
// of the template's events, the App or the operator. In a public repository GitHub also blocks `pull_request_target`
// by default (since 2026-12-02), so the piece is missing unless an active policy allows it. Nothing here writes; the
// operator fixes a policy in the browser, at the policy's own settings page as GitHub links it (`_links.html`).
import { matchesGlob } from "node:path";
import type { Gh, Piece } from "../onboard.ts";
import { FORWARDER_PATH, template } from "./forwarder.ts";
import { api } from "./gh-api.ts";

const PULL_REQUEST_TARGET = "pull_request_target";

/** The App as an Actions policy's actors can name it: its installation on the repository, or the App itself. */
export interface AppActor {
  slug: string;
  installationId: number;
  appId?: number;
}

interface Actor {
  id: number;
  type: string;
}

interface Policy {
  id: number;
  name: string;
  enforcement: string;
  conditions?: { workflow_path?: { include?: string[]; exclude?: string[] } };
  rules?: {
    type: string;
    parameters: { allowed_events?: string[]; allowed_actors?: Actor[] };
  }[];
  _links?: { html?: { href?: string } };
}

// The events the forwarder template triggers on: the keys of its top-level `on:` map.
async function forwarderEvents() {
  const on = /^on:\n((?:[ \t]+.*\n|\n)*)/mu.exec(await template())?.[1] ?? "";
  return [...on.matchAll(/^ {2}([a-z_]+):/gmu)].map(([, event]) => event!);
}

// Whether the policy targets the forwarder. Per GitHub's REST reference, an empty `include` or `~ALL` includes every
// workflow, and a match in `exclude` leaves it out.
function targetsForwarder({ conditions }: Policy) {
  const { include = [], exclude = [] } = conditions?.workflow_path ?? {};
  const matches = (pattern: string) => matchesGlob(FORWARDER_PATH, pattern);
  return (
    (!include.length || include.includes("~ALL") || include.some(matches)) &&
    !exclude.some(matches)
  );
}

const listed = (actors: Actor[], type: string, id: number | undefined) =>
  actors.some((actor) => actor.type === type && actor.id === id);

interface Assessed {
  events: string[];
  app: AppActor;
  /** The operator's gh user, read once and only when a policy restricts actors. */
  operator: () => Promise<{ id: number; login: string }>;
}

// What one policy refuses the forwarder, if anything.
async function refusals(policy: Policy, { events, app, operator }: Assessed) {
  const reasons: string[] = [];
  if (!targetsForwarder(policy)) return reasons;
  for (const { type, parameters } of policy.rules ?? []) {
    if (type === "restrict_action_events")
      for (const event of events)
        if (!parameters.allowed_events?.includes(event))
          reasons.push(`the event ${event}`);
    if (type !== "restrict_actions_actors") continue;
    const actors = parameters.allowed_actors ?? [];
    if (
      !listed(actors, "IntegrationInstallation", app.installationId) &&
      !listed(actors, "App", app.appId)
    )
      reasons.push(`the ${app.slug} installation ${app.installationId}`);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Read once, on the first actor rule.
    const { id, login } = await operator();
    if (!listed(actors, "User", id))
      reasons.push(`the operator ${login} (user ${id})`);
  }
  return reasons;
}

// The active policies that refuse the forwarder, each with what it refuses.
async function blockingPolicies(repository: string, app: AppActor, gh: Gh) {
  const pages = await api<{ policies: Policy[] }[]>(
    gh,
    `repos/${repository}/actions/policies`,
    "--paginate",
    "--slurp"
  );
  let operator: Promise<{ id: number; login: string }> | undefined;
  const assessed: Assessed = {
    events: await forwarderEvents(),
    app,
    operator: () => (operator ??= api(gh, "user")),
  };
  const blocking: { policy: Policy; reasons: string[] }[] = [];
  let allowsPullRequestTarget = false;
  for (const { id, enforcement } of pages.flatMap(({ policies }) => policies)) {
    if (enforcement !== "active") continue;
    // oxlint-disable eslint/no-await-in-loop -- Policies are few; one read each, in list order.
    const policy = await api<Policy>(
      gh,
      `repos/${repository}/actions/policies/${id}`
    );
    const reasons = await refusals(policy, assessed);
    // oxlint-enable eslint/no-await-in-loop
    if (reasons.length) blocking.push({ policy, reasons });
    allowsPullRequestTarget ||=
      targetsForwarder(policy) &&
      (policy.rules ?? []).some(
        ({ type, parameters }) =>
          type === "restrict_action_events" &&
          parameters.allowed_events?.includes(PULL_REQUEST_TARGET)
      );
  }
  return { events: assessed.events, blocking, allowsPullRequestTarget };
}

export async function assessActionsPolicy(
  repository: string,
  app: AppActor,
  gh: Gh
): Promise<Piece> {
  // GitHub's documented path to a repository's policies; the docs give no URL for the Policies page itself.
  const settings = `https://github.com/${repository}/settings, then Actions, then Policies`;
  let assessed: Awaited<ReturnType<typeof blockingPolicies>>;
  let isPublic: boolean;
  try {
    const repo = await api<{ private: boolean }>(gh, `repos/${repository}`);
    isPublic = !repo.private;
    assessed = await blockingPolicies(repository, app, gh);
  } catch (error) {
    // gh's errors name the call and GitHub's answer, never a credential.
    return {
      piece: "actions-policy",
      status: "blocked",
      detail: `reading the Actions policies: ${(error as Error).message}`,
      hint: `Check the operator's gh may read ${repository}'s Actions settings (gh auth status), or review the policies at ${settings}`,
    };
  }
  const { events, blocking, allowsPullRequestTarget } = assessed;
  if (!blocking.length && isPublic && !allowsPullRequestTarget)
    // Fix mode cannot create a policy: `onboard` reports this row blocked there, as for a missing installation.
    return {
      piece: "actions-policy",
      status: "missing",
      detail: `${repository} is public, where GitHub blocks ${PULL_REQUEST_TARGET} by default since 2026-12-02, and no active Actions policy allows ${PULL_REQUEST_TARGET} for the forwarder`,
      hint: `Create a policy in the browser that allows ${events.join(" and ")} for ${FORWARDER_PATH}, with no actor limit or one that lists the owner and ${app.slug}: ${settings}`,
    };
  if (!blocking.length)
    return {
      piece: "actions-policy",
      status: "present",
      detail: isPublic
        ? `an active Actions policy allows the forwarder's events`
        : "no active Actions policy blocks the forwarder",
    };
  return {
    piece: "actions-policy",
    status: "blocked",
    detail: blocking
      .map(
        ({ policy, reasons }) =>
          `policy ${policy.id} (${policy.name}) does not allow ${reasons.join(", ")}`
      )
      .join("; "),
    hint: `Allow the forwarder's events (${events.join(", ")}), ${app.slug} and the operator in each policy, in the browser: ${blocking
      .map(({ policy: { _links: links } }) => links?.html?.href ?? settings)
      .join(" ")}`,
  };
}
