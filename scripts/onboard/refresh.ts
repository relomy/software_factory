// `--refresh-secrets` of the onboarding command, private to `scripts/onboard.ts`: the dispatch secret re-set on every
// Served repository with a forwarder, for rotating the shared dispatch token. The operator's gh lists the operator's
// own non-archived repositories; the App's installation tokens are each scoped to one repository, so none can list
// the installation's. The onboarding assessment of each finds the Served ones (the App installed, a valid
// `.factory.json` on the default branch) and their forwarder; fix mode's secret path (`./dispatch-token.ts`) re-sets
// the secret.
import type { Fetch, Gh, Piece } from "../onboard.ts";
import { readDispatchToken, setDispatchSecret } from "./dispatch-token.ts";
import { api } from "./gh-api.ts";

export interface RefreshedRepository {
  repository: string;
  /** False for a Served repository whose forwarder is not the template: its secret is left alone. */
  onboarded: boolean;
  /** The dispatch secret, fixed or blocked; or, not onboarded, the forwarder piece with its fix hint. */
  piece: Piece;
}

export interface RefreshReport {
  mode: "refresh-secrets";
  /** The Served repositories, in the order listed. Every other repository is left out. */
  repositories: RefreshedRepository[];
  /** Why the refresh stopped before the remaining repositories: an unusable token file or App installation lookup. */
  stopped?: Piece;
}

type Assess = (
  repository: string,
  deps: { gh: Gh; fetch: Fetch; dispatchTokenFile: string }
) => Promise<{ pieces: Piece[] }>;

async function ownRepositories(gh: Gh) {
  const pages = await api<{ full_name: string; archived: boolean }[][]>(
    gh,
    "user/repos?affiliation=owner&per_page=100",
    "--paginate",
    "--slurp"
  );
  return pages
    .flat()
    .filter(({ archived }) => !archived)
    .map(({ full_name: name }) => name);
}

export async function refreshAll(
  deps: Parameters<Assess>[1],
  assess: Assess
): Promise<RefreshReport> {
  const mode = "refresh-secrets";
  const repositories: RefreshedRepository[] = [];
  // Missing, unsafe or empty: explained, and nothing listed or written.
  const token = await readDispatchToken(deps.dispatchTokenFile);
  if (!("value" in token)) return { mode, repositories, stopped: token };
  for (const repository of await ownRepositories(deps.gh)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One repository at a time, in the order listed.
    const { pieces } = await assess(repository, deps);
    const piece = (name: Piece["piece"]) =>
      pieces.find((candidate) => candidate.piece === name);
    const installation = piece("app-installation");
    // The App settings or the lookup failed, so whether any repository is served is unknown.
    if (installation?.status === "blocked")
      return { mode, repositories, stopped: installation };
    const forwarder = piece("forwarder-workflow");
    // The App not installed, or no valid `.factory.json`: not served.
    if (!forwarder) continue;
    repositories.push(
      forwarder.status === "present"
        ? {
            repository,
            onboarded: true,
            // oxlint-disable-next-line eslint/no-await-in-loop -- Writes run in the order listed.
            piece: await setDispatchSecret(repository, {
              gh: deps.gh,
              token: token.value,
            }),
          }
        : { repository, onboarded: false, piece: forwarder }
    );
  }
  return { mode, repositories };
}

// Whether the refresh succeeded: nothing blocked. A Served repository that is not onboarded is reported, not a failure.
export function refreshPasses({ repositories, stopped }: RefreshReport) {
  return (
    !stopped && repositories.every(({ piece }) => piece.status !== "blocked")
  );
}
