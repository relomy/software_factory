// The onboarding module: what a Source repository still needs before the factory serves it.
//
//   onboard(repository, mode, { gh, fetch }) -> Report
//
// `gh` is the operator's gh runner (the real runner or `fakeGh`) and `fetch` the GitHub App API transport (the real
// fetch or `fakeGithubApp`). One assessment of what is missing feeds every mode; `check` writes nothing. The App
// settings are the Software Factory repository variables the factory workflow uses, read with the operator's gh.
import { readFile } from "node:fs/promises";
import {
  FactoryConfigError,
  loadFactoryConfig,
  type ReadFileAtCommit,
} from "../coordinator/factory-config.ts";
import {
  APP_NOT_INSTALLED,
  mintInstallationToken,
  parseAppKey,
} from "../coordinator/writer-access.mjs";

export type OnboardMode = "check";
export type PieceName =
  "app-installation" | "factory-config" | "request-labels" | "dispatch-secret";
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

export type Gh = (args: string[]) => Promise<string>;
export type Fetch = Parameters<typeof mintInstallationToken>[0]["fetch"];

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

async function appInstallation(
  repository: string,
  { gh, fetch }: { gh: Gh; fetch: Fetch }
): Promise<Piece> {
  const variables = JSON.parse(
    await gh([
      "variable",
      "list",
      "--repo",
      FACTORY_REPOSITORY,
      "--json",
      "name,value",
    ])
  ) as { name: string; value: string }[];
  const variable = (name: string) =>
    variables.find((entry) => entry.name === name)?.value ?? "";
  const slug = variable("FACTORY_APP_SLUG");
  try {
    const keyFile = variable("FACTORY_APP_KEY_FILE");
    // The narrowest permission: the token is never used, only the lookup it requires.
    await mintInstallationToken({
      key: parseAppKey(await readFile(keyFile, "utf8")),
      settings: {
        keyFile,
        clientId: variable("FACTORY_APP_CLIENT_ID"),
        slug,
        permissions: { metadata: "read" },
      },
      repository,
      fetch,
    });
  } catch (error) {
    // The minting module's errors name a stage and a closed reason, never a token or key.
    const detail = (error as Error).message;
    if ((error as { code?: unknown }).code === APP_NOT_INSTALLED)
      return {
        piece: "app-installation",
        status: "missing",
        detail,
        hint: `Install ${slug} on ${repository}: https://github.com/apps/${slug}/installations/new`,
      };
    return {
      piece: "app-installation",
      status: "blocked",
      detail,
      hint: `Check the App settings FACTORY_APP_CLIENT_ID, FACTORY_APP_SLUG and FACTORY_APP_KEY_FILE in ${FACTORY_REPOSITORY}'s Actions variables`,
    };
  }
  return {
    piece: "app-installation",
    status: "present",
    detail: `${slug} is installed on ${repository}`,
  };
}

async function factoryConfig(repository: string, gh: Gh): Promise<Piece> {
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
      piece: "factory-config",
      status: "missing",
      detail: error.message,
      hint: `Write a valid .factory.json on ${repository}'s default branch: ${TARGET_REPOS_DOC}`,
    };
  }
  return {
    piece: "factory-config",
    status: "present",
    detail: `.factory.json at ${sha.slice(0, 7)} is valid`,
  };
}

async function requestLabels(repository: string, gh: Gh): Promise<Piece> {
  const pages = await api<{ name: string }[][]>(
    gh,
    `repos/${repository}/labels`,
    "--paginate",
    "--slurp"
  );
  const names = new Set(pages.flat().map(({ name }) => name));
  const missing = REQUEST_LABELS.filter((label) => !names.has(label));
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
    hint: `Create each missing label: gh label create <name> --repo ${repository}`,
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
  const pieces: Piece[] = [];
  for (const precondition of [
    () => appInstallation(repository, { gh, fetch }),
    () => factoryConfig(repository, gh),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each precondition gates the next.
    const piece = await precondition();
    pieces.push(piece);
    if (piece.status !== "present") return { pieces, stopped: true };
  }
  pieces.push(
    await requestLabels(repository, gh),
    await dispatchSecret(repository, gh)
  );
  return { pieces, stopped: false };
}

export async function onboard(
  repository: string,
  mode: OnboardMode,
  deps: { gh: Gh; fetch: Fetch }
): Promise<Report> {
  return { repository, mode, ...(await assess(repository, deps)) };
}

// Whether the command succeeded: nothing blocked, and in `check` nothing missing.
export function reportPasses({ mode, pieces }: Report) {
  return pieces.every(
    ({ status }) =>
      status !== "blocked" && (mode !== "check" || status !== "missing")
  );
}
