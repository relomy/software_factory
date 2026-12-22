// The Actions policy piece of the onboarding command, private to `scripts/onboard.ts`. Check only: the operator's gh
// reads the repository's Actions policies (`GET /repos/{owner}/{repo}/actions/policies`, then each one by id, since
// the list omits rules) and the piece is blocked when an active policy that targets the forwarder refuses one of the
// template's events, the App or the operator. In a public repository GitHub also blocks `pull_request_target` by
// default (since 2026-12-02), so the piece is missing unless an active policy allows it; the row then names each
// policy meant for the forwarder that does not qualify, and why. An active policy that restricts the forwarder and
// other workflows too is reported with a warning, since it restricts their runs as well. The assessment only reads.
// When a public repository has no policy meant for the forwarder at all, it also returns the policy fix mode creates
// (`./fix.ts`, through the operator's gh); every other case is the operator's, in the browser at the policy's own
// settings page as GitHub links it (`_links.html`), or with the `gh api` command the hint prints.
import { matchesGlob } from "node:path";
import type { Gh, Piece } from "../onboard.ts";
import { FORWARDER_PATH, template } from "./forwarder.ts";
import { api } from "./gh-api.ts";

const PULL_REQUEST_TARGET = "pull_request_target";

export const POLICY_NAME = "factory-dispatch: allow pull_request_target";

/** The policy fix mode creates: the forwarder's events on its workflow path, with no actor rule (its owner-sender gate
 * already restricts who can dispatch; ADR 0013, item 8). */
export interface PolicyBody {
  name: string;
  target: "actions";
  enforcement: "active";
  conditions: { workflow_path: { include: string[]; exclude: string[] } };
  rules: {
    type: "restrict_action_events";
    parameters: { allowed_events: string[] };
  }[];
}

export const policyBody = (events: string[]): PolicyBody => ({
  name: POLICY_NAME,
  target: "actions",
  enforcement: "active",
  conditions: { workflow_path: { include: [FORWARDER_PATH], exclude: [] } },
  rules: [
    { type: "restrict_action_events", parameters: { allowed_events: events } },
  ],
});

/** The `gh api` arguments that create the policy, its JSON body on stdin. */
export const createArgs = (repository: string) => [
  "api",
  "--method",
  "POST",
  `repos/${repository}/actions/policies`,
  "--input",
  "-",
];

// The command a hint prints, for the operator to run by hand where fix mode writes nothing.
const createCommand = (repository: string, events: string[]) =>
  `echo '${JSON.stringify(policyBody(events))}' | gh ${createArgs(repository).join(" ")}`;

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

// The workflow paths of a policy for the forwarder whose rules may restrict other workflows too, or undefined.
// Onboarding cannot see the repository's other workflows, so any include but the forwarder's own path counts.
function broadPaths({ conditions, rules }: Policy) {
  const include = conditions?.workflow_path?.include ?? [];
  if (!rules?.length) return;
  if (include.length && include.every((path) => path === FORWARDER_PATH))
    return;
  return include.length ? include.join(", ") : "every workflow";
}

const allowsPullRequestTarget = ({ rules = [] }: Policy) =>
  rules.some(
    ({ type, parameters }) =>
      type === "restrict_action_events" &&
      parameters.allowed_events?.includes(PULL_REQUEST_TARGET),
  );

const listed = (actors: Actor[], type: string, id: number | undefined) =>
  actors.some((actor) => actor.type === type && actor.id === id);

interface Assessed {
  events: string[];
  app: AppActor;
  /** The operator's gh user, read once and only when a policy restricts actors. */
  operator: () => Promise<{ id: number; login: string }>;
}

// What one policy's rules refuse the forwarder, if anything, wherever the policy applies.
async function refusals(policy: Policy, { events, app, operator }: Assessed) {
  const reasons: string[] = [];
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

// Why a policy meant for the forwarder (it targets it, or allows pull_request_target) does not let it run in a
// public repository, or undefined for a policy meant for other workflows.
async function shortfalls(policy: Policy, assessed: Assessed) {
  const targets = targetsForwarder(policy);
  if (!targets && !allowsPullRequestTarget(policy)) return;
  const reasons: string[] = [];
  if (policy.enforcement !== "active")
    reasons.push(`it is ${policy.enforcement}, not active`);
  if (!targets) reasons.push(`its workflow paths leave out ${FORWARDER_PATH}`);
  const refused = new Set(await refusals(policy, assessed));
  if (!allowsPullRequestTarget(policy))
    refused.add(`the event ${PULL_REQUEST_TARGET}`);
  if (refused.size)
    reasons.push(`it does not allow ${[...refused].join(", ")}`);
  return reasons;
}

// Every policy of the repository, each read by id for its conditions and rules.
async function readPolicies(repository: string, gh: Gh) {
  const pages = await api<{ policies: Policy[] }[]>(
    gh,
    `repos/${repository}/actions/policies`,
    "--paginate",
    "--slurp",
  );
  const policies: Policy[] = [];
  // oxlint-disable eslint/no-await-in-loop -- Policies are few; one read each, in list order.
  for (const { id } of pages.flatMap((page) => page.policies))
    policies.push(
      await api<Policy>(gh, `repos/${repository}/actions/policies/${id}`),
    );
  // oxlint-enable eslint/no-await-in-loop
  return policies;
}

const named = ({ id, name }: Policy) => `policy ${id} (${name})`;

export async function assessActionsPolicy(
  repository: string,
  app: AppActor,
  gh: Gh,
): Promise<{ piece: Piece; create?: PolicyBody }> {
  // GitHub's documented path to a repository's policies; the docs give no URL for the Policies page itself.
  const settings = `https://github.com/${repository}/settings, then Actions, then Policies`;
  const link = ({ _links: links }: Policy) => links?.html?.href ?? settings;
  let policies: Policy[];
  let isPublic: boolean;
  try {
    const repo = await api<{ private: boolean }>(gh, `repos/${repository}`);
    isPublic = !repo.private;
    policies = await readPolicies(repository, gh);
  } catch (error) {
    // gh's errors name the call and GitHub's answer, never a credential.
    return {
      piece: {
        piece: "actions-policy",
        status: "blocked",
        detail: `reading the Actions policies: ${(error as Error).message}`,
        hint: `Check the operator's gh may read ${repository}'s Actions settings (gh auth status), or review the policies at ${settings}`,
      },
    };
  }
  let operator: Promise<{ id: number; login: string }> | undefined;
  const assessed: Assessed = {
    events: await forwarderEvents(),
    app,
    operator: () => (operator ??= api(gh, "user")),
  };
  const { events } = assessed;
  const active = policies.filter(
    (policy) => policy.enforcement === "active" && targetsForwarder(policy),
  );
  const blocking: { policy: Policy; reasons: string[] }[] = [];
  for (const policy of active) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- The operator is read once, on the first actor rule.
    const reasons = await refusals(policy, assessed);
    if (reasons.length) blocking.push({ policy, reasons });
  }
  const actors = `with no actor limit or one that lists the owner and ${app.slug}`;
  if (!blocking.length && isPublic && !active.some(allowsPullRequestTarget)) {
    const unqualified: string[] = [];
    const links: string[] = [];
    for (const policy of policies) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- The operator is read once, on the first actor rule.
      const reasons = await shortfalls(policy, assessed);
      if (!reasons) continue;
      unqualified.push(
        `${named(policy)} does not qualify: ${reasons.join("; ")}`,
      );
      links.push(link(policy));
    }
    const detail = `${repository} is public, where GitHub blocks ${PULL_REQUEST_TARGET} by default since 2026-12-02, and no active Actions policy allows ${PULL_REQUEST_TARGET} for the forwarder`;
    // With no policy meant for the forwarder, fix mode creates one; otherwise the row is blocked there, as for a
    // missing installation, and writes nothing.
    const command = createCommand(repository, events);
    const create = `create the policy ${POLICY_NAME} (events ${events.join(" and ")}, workflow path ${FORWARDER_PATH}, no actor rule) with: ${command}`;
    return {
      piece: {
        piece: "actions-policy",
        status: "missing",
        detail: [detail, ...unqualified].join("; "),
        hint: links.length
          ? `Fix ${links.length > 1 ? "each" : "the"} policy in the browser so it is active, allows ${events.join(" and ")} and has ${FORWARDER_PATH} as its only workflow path, ${actors}: ${links.join(" ")}. Or ${create}`
          : `Create a policy in the browser that allows ${events.join(" and ")}, with ${FORWARDER_PATH} as its only workflow path, ${actors}: ${settings}. Or ${create}`,
      },
      ...(links.length ? {} : { create: policyBody(events) }),
    };
  }
  const broad = active.flatMap((policy) => {
    const paths = broadPaths(policy);
    return paths ? [{ policy, paths }] : [];
  });
  const warning = broad.length
    ? `; warning: ${broad
        .map(
          ({ policy, paths }) =>
            `${named(policy)} applies to workflows besides the forwarder (workflow paths: ${paths}), so its rules restrict their runs too`,
        )
        .join("; ")}`
    : "";
  const scoping = `Scope the policy's workflow path to ${FORWARDER_PATH} alone, in the browser, so its rules stop restricting other workflows: ${broad
    .map(({ policy }) => link(policy))
    .join(" ")}`;
  if (!blocking.length)
    return {
      piece: {
        piece: "actions-policy",
        status: "present",
        detail: `${
          isPublic
            ? `an active Actions policy allows the forwarder's events`
            : "no active Actions policy blocks the forwarder"
        }${warning}`,
        ...(broad.length ? { hint: scoping } : {}),
      },
    };
  return {
    piece: {
      piece: "actions-policy",
      status: "blocked",
      detail: `${blocking
        .map(
          ({ policy, reasons }) =>
            `${named(policy)} does not allow ${reasons.join(", ")}`,
        )
        .join("; ")}${warning}`,
      hint: `Allow the forwarder's events (${events.join(", ")}), ${app.slug} and the operator in each policy, in the browser: ${blocking
        .map(({ policy }) => link(policy))
        .join(
          " ",
        )}${broad.length ? `. ${scoping}` : ""}. Or create the policy ${POLICY_NAME} (events ${events.join(" and ")}, workflow path ${FORWARDER_PATH}, no actor rule) with: ${createCommand(repository, events)}`,
    },
  };
}
