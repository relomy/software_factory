// `--refresh-secrets` of the onboarding command, private to `scripts/onboard.ts`: the dispatch secret re-set on every
// Served repository with a forwarder, for rotating the shared dispatch token. The operator's gh lists the operator's
// own non-archived repositories; the App's installation tokens are each scoped to one repository, so none can list
// the installation's. The onboarding assessment of each finds the Served ones (the App installed, a valid
// `.factory.json` on the default branch) and their forwarder; fix mode's secret path (`./dispatch-token.ts`) re-sets
// the secret.
import type { Fetch, Gh, Piece } from "../onboard.ts";
import { isRepositoryName } from "../repository-name.ts";
import { readDispatchToken, setDispatchSecret } from "./dispatch-token.ts";
import { api } from "./gh-api.ts";
import { appSettings } from "./installation.ts";

export interface RefreshedRepository {
  repository: string;
  /** Whether the repository has a forwarder: false for a Served one without, whose secret is left alone. */
  onboarded: boolean;
  /** The dispatch secret, fixed or blocked; not onboarded, the forwarder piece with its fix hint; or, when the
   * assessment could not decide whether the repository is served, the piece it was blocked on. */
  piece: Piece;
}

export interface RefreshReport {
  mode: "refresh-secrets";
  /** The Served repositories and those the assessment was blocked on, in the order listed. Every other repository is
   * left out. */
  repositories: RefreshedRepository[];
  /** Why the refresh stopped before any repository: an unusable token file or App settings. */
  stopped?: Piece;
}

type Assess = (
  repository: string,
  deps: { gh: Gh; fetch: Fetch; dispatchTokenFile: string },
) => Promise<{ pieces: Piece[]; forwarder?: { exists: boolean } }>;

async function ownRepositories(gh: Gh) {
  const pages = await api<{ full_name: string; archived: boolean }[][]>(
    gh,
    "user/repos?affiliation=owner&per_page=100",
    "--paginate",
    "--slurp",
  );
  // A name the receiver refuses is never served, so it is not assessed either.
  return pages
    .flat()
    .filter(({ archived }) => !archived)
    .map(({ full_name: name }) => name)
    .filter(isRepositoryName);
}

export async function refreshAll(
  deps: Parameters<Assess>[1],
  assess: Assess,
): Promise<RefreshReport> {
  const mode = "refresh-secrets";
  const repositories: RefreshedRepository[] = [];
  // Missing, unsafe or empty: explained, and nothing listed or written.
  const token = await readDispatchToken(deps.dispatchTokenFile);
  if (!("value" in token)) return { mode, repositories, stopped: token };
  // No App settings or key: no repository can be found served. Any other failure is one repository's.
  const settings = await appSettings(deps.gh);
  if ("piece" in settings) return { mode, repositories, stopped: settings };
  for (const repository of await ownRepositories(deps.gh)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One repository at a time, in the order listed.
    const refreshed = await refreshOne(repository, deps, assess, token.value);
    if (refreshed) repositories.push(refreshed);
  }
  return { mode, repositories };
}

// One repository's line of the report, or undefined when it is not served.
async function refreshOne(
  repository: string,
  deps: Parameters<Assess>[1],
  assess: Assess,
  token: string,
): Promise<RefreshedRepository | undefined> {
  const { pieces, forwarder } = await assess(repository, deps);
  const piece = pieces.find(({ piece: name }) => name === "forwarder-workflow");
  // The forwarder file, matching the template or not, dispatches with the secret: re-set it, and keep the forwarder's
  // fix hint when it differs.
  if (piece && forwarder?.exists) {
    const secret = await setDispatchSecret(repository, { gh: deps.gh, token });
    const hint = secret.hint ?? piece.hint;
    return {
      repository,
      onboarded: true,
      piece: { ...secret, ...(hint ? { hint } : {}) },
    };
  }
  if (piece) return { repository, onboarded: false, piece };
  // Stopped on a blocked read or lookup, so whether the repository is served is unknown.
  const last = pieces.at(-1);
  if (last?.status === "blocked")
    return { repository, onboarded: false, piece: last };
  // The App not installed, or no valid `.factory.json`: not served.
  return undefined;
}

// Whether the refresh succeeded: nothing blocked. A Served repository that is not onboarded is reported, not a failure.
export function refreshPasses({ repositories, stopped }: RefreshReport) {
  return (
    !stopped && repositories.every(({ piece }) => piece.status !== "blocked")
  );
}
