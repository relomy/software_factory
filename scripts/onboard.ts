// The onboarding module: what a Source repository still needs before the factory serves it.
//
//   onboard(repository, mode, { gh, fetch }) -> Report
//
// `gh` is the operator's gh runner (the real runner or `fakeGh`) and `fetch` the GitHub App API transport (the real
// fetch or `fakeGithubApp`). One assessment of what is missing feeds every mode; `check` writes nothing, and `fix`
// writes each missing piece it can (`scripts/onboard/fix.ts`). `refreshSecrets({ gh, fetch })` runs the same
// assessment over each of the operator's repositories and re-sets the dispatch secret on the Served ones with a
// forwarder (`scripts/onboard/refresh.ts`).
import {
  FactoryConfigError,
  loadFactoryConfig,
  type ReadFileAtCommit,
} from "../coordinator/factory-config.ts";
import type { mintInstallationToken } from "../coordinator/writer-access.mjs";
import { fixPieces } from "./onboard/fix.ts";
import { assessForwarder } from "./onboard/forwarder.ts";
import { appInstallation } from "./onboard/installation.ts";
import { assessActionsPolicy } from "./onboard/policy.ts";
import { refreshAll, type RefreshReport } from "./onboard/refresh.ts";

export type { RefreshReport };

export type OnboardMode = "check" | "fix";
export type PieceName =
  | "app-installation"
  | "factory-config"
  | "request-labels"
  | "dispatch-secret"
  | "forwarder-workflow"
  | "actions-policy";
export type PieceStatus = "present" | "missing" | "fixed" | "blocked";

export interface Piece {
  piece: PieceName;
  status: PieceStatus;
  /** What was found, in one line. Never a secret value. */
  detail: string;
  /** What the operator does next; absent when the piece is present. */
  hint?: string;
}

export interface Report {
  repository: string;
  mode: OnboardMode;
  pieces: Piece[];
  /** A precondition failed, so later pieces were not assessed. */
  stopped: boolean;
}

/** A gh runner: `env` adds to the operator's environment (an App token as `GH_TOKEN`), `input` is stdin. */
export type Gh = (
  args: string[],
  options?: { env?: Record<string, string>; input?: string }
) => Promise<string>;
export type Fetch = Parameters<typeof mintInstallationToken>[0]["fetch"];
/** Mints an App installation token for the repository with these permissions. */
export type Mint = (permissions: Record<string, string>) => Promise<string>;

const FACTORY_REPOSITORY = "relomy/software_factory";
const TARGET_REPOS_DOC = `https://github.com/${FACTORY_REPOSITORY}/blob/main/docs/coordinator/target-repos.md`;
export const REQUEST_LABELS = [
  "agent:implement",
  "agent:explore",
  "agent:review",
  "agent:in-progress",
  "agent:needs-attention",
];
const DISPATCH_SECRET = "FACTORY_DISPATCH_TOKEN";
const DISPATCH_TOKEN_FILE = "~/.config/software-factory/dispatch-token";

async function api<T>(gh: Gh, path: string, ...flags: string[]) {
  return JSON.parse(await gh(["api", path, ...flags])) as T;
}

// The piece, and the default branch's commit it was read at, which the forwarder is read at too.
async function factoryConfig(
  repository: string,
  gh: Gh
): Promise<{ piece: Piece; sha: string }> {
  const { sha } = await api<{ sha: string }>(
    gh,
    `repos/${repository}/commits/HEAD`
  );
  const readFileAtCommit: ReadFileAtCommit = async ({ commit, path }) => {
    const { tree } = await api<{
      tree: { path: string; type: string; sha: string }[];
    }>(gh, `repos/${repository}/git/trees/${commit}`);
    const entry = tree.find(
      (candidate) => candidate.path === path && candidate.type === "blob"
    );
    if (!entry) return undefined;
    const blob = await api<{ content: string }>(
      gh,
      `repos/${repository}/git/blobs/${entry.sha}`
    );
    return Buffer.from(blob.content, "base64").toString("utf8");
  };
  try {
    await loadFactoryConfig({ commit: sha }, { readFileAtCommit });
  } catch (error) {
    if (!(error instanceof FactoryConfigError)) throw error;
    // Never generated: the repository's configuration is the operator's decision.
    return {
      piece: {
        piece: "factory-config",
        status: "missing",
        detail: error.message,
        hint: `Write a valid .factory.json on ${repository}'s default branch: ${TARGET_REPOS_DOC}`,
      },
      sha,
    };
  }
  return {
    piece: {
      piece: "factory-config",
      status: "present",
      detail: `.factory.json at ${sha.slice(0, 7)} is valid`,
    },
    sha,
  };
}

async function missingLabels(repository: string, gh: Gh) {
  const pages = await api<{ name: string }[][]>(
    gh,
    `repos/${repository}/labels`,
    "--paginate",
    "--slurp"
  );
  const names = new Set(pages.flat().map(({ name }) => name));
  return REQUEST_LABELS.filter((label) => !names.has(label));
}

function requestLabels(repository: string, missing: string[]): Piece {
  if (!missing.length)
    return {
      piece: "request-labels",
      status: "present",
      detail: "all five agent:* labels exist",
    };
  return {
    piece: "request-labels",
    status: "missing",
    detail: `missing ${missing.join(", ")}`,
    hint: `Run npm run onboard -- ${repository} to create them, or create each: gh label create <name> --repo ${repository}`,
  };
}

async function dispatchSecret(repository: string, gh: Gh): Promise<Piece> {
  const pages = await api<{ secrets: { name: string }[] }[]>(
    gh,
    `repos/${repository}/actions/secrets`,
    "--paginate",
    "--slurp"
  );
  const present = pages
    .flatMap(({ secrets }) => secrets)
    .some(({ name }) => name === DISPATCH_SECRET);
  if (present)
    return {
      piece: "dispatch-secret",
      status: "present",
      detail: `${DISPATCH_SECRET} is set`,
    };
  return {
    piece: "dispatch-secret",
    status: "missing",
    detail: `${DISPATCH_SECRET} is not set`,
    hint: `Set it from the shared dispatch token file, value on stdin: gh secret set ${DISPATCH_SECRET} --repo ${repository} < ${DISPATCH_TOKEN_FILE}`,
  };
}

// The one assessment of what is missing, shared by every mode. A precondition (the App installation, then
// `.factory.json`) that is not present stops it before anything else is read, and so before any write.
async function assess(
  repository: string,
  { gh, fetch }: { gh: Gh; fetch: Fetch }
) {
  const installation = await appInstallation(repository, { gh, fetch });
  const { mint, app } = installation;
  const pieces: Piece[] = [installation.piece];
  if (installation.piece.status !== "present" || !app)
    return { pieces, stopped: true, mint, labels: [] };
  const config = await factoryConfig(repository, gh);
  pieces.push(config.piece);
  if (config.piece.status !== "present")
    return { pieces, stopped: true, mint, labels: [] };
  const labels = await missingLabels(repository, gh);
  const forwarder = await assessForwarder(repository, config.sha, gh);
  pieces.push(
    requestLabels(repository, labels),
    await dispatchSecret(repository, gh),
    forwarder.piece,
    await assessActionsPolicy(repository, app, gh)
  );
  return { pieces, stopped: false, mint, labels, forwarder: forwarder.state };
}

// Re-sets the dispatch secret on every Served repository with a forwarder, from the shared dispatch token file.
export const refreshSecrets = (deps: { gh: Gh; fetch: Fetch }) =>
  refreshAll(deps, assess);
export { refreshPasses } from "./onboard/refresh.ts";

export async function onboard(
  repository: string,
  mode: OnboardMode,
  deps: { gh: Gh; fetch: Fetch }
): Promise<Report> {
  const { pieces, stopped, mint, labels, forwarder } = await assess(
    repository,
    deps
  );
  if (mode === "check" || stopped) return { repository, mode, pieces, stopped };
  return {
    repository,
    mode,
    pieces: await fixPieces(repository, pieces, {
      gh: deps.gh,
      mint,
      labels,
      ...(forwarder ? { forwarder } : {}),
    }),
    stopped,
  };
}

// Whether the command succeeded: every piece present, or fixed.
export function reportPasses({ pieces }: Report) {
  return pieces.every(({ status }) => ["present", "fixed"].includes(status));
}
