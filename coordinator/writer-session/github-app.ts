// The GitHub App writer source: on the host, sign a short-lived RS256 App JWT with `node:crypto`, look up the App's
// installation on the run's one repository, and exchange the JWT for an installation token scoped to that
// repository and the operation's permissions, then read the App bot's user id. Private to
// `coordinator/writer-session.ts`.
// No token, JWT, key or response text ever enters an error: failures name only a stage, a closed reason and GitHub's
// request ID.
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { githubRequestId } from "../github-request-id.ts";

// Each operation's permission subset, from the table in docs/forwarded-requests.md; `metadata: read` is implied. Never
// Administration, Workflows or Actions.
const IMPLEMENT_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
};
const REQUEST_PERMISSIONS = { contents: "read", issues: "write" };
// The factory user's checkout refresh (`scripts/factory-checkout-refresh.ts`) only fetches: no issues, no writes. It is
// not a coordinator command: only `openRefreshSession` selects it, never a command line or a forwarded request.
const REFRESH_PERMISSIONS = { contents: "read" };
// A forwarded request's receiver deletes the request label from its target: an issue (Implement, Explore) needs
// `issues: write`, and a pull request (Review, update-branch) also `pull_requests: write`.
const REVIEW_REQUEST_PERMISSIONS = {
  ...REQUEST_PERMISSIONS,
  pull_requests: "write",
};
interface OperationPermissions {
  command: Record<string, string>;
  forwardedRequest: Record<string, string>;
}
const OPERATION_PERMISSIONS: Record<string, OperationPermissions> = {
  explore: {
    command: REQUEST_PERMISSIONS,
    forwardedRequest: REQUEST_PERMISSIONS,
  },
  run: {
    command: IMPLEMENT_PERMISSIONS,
    forwardedRequest: REQUEST_PERMISSIONS,
  },
  review: {
    command: IMPLEMENT_PERMISSIONS,
    forwardedRequest: REVIEW_REQUEST_PERMISSIONS,
  },
  // Reads and comments on a pull request, pushes its branch and sets labels: Review's permissions, no more.
  "update-branch": {
    command: IMPLEMENT_PERMISSIONS,
    forwardedRequest: REVIEW_REQUEST_PERMISSIONS,
  },
};

export interface GithubAppFlags {
  keyFile?: string;
  clientId?: string;
  slug?: string;
}

export interface GithubAppSettings {
  keyFile: string;
  clientId: string;
  slug: string;
  permissions: Record<string, string>;
}

export type Fetch = (
  input: string,
  init: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "json" | "headers">>;

// The App flags of one writer request, validated before any file or GitHub access; undefined without them.
export function githubAppSettings(
  { keyFile, clientId, slug }: GithubAppFlags,
  command: string | undefined,
  unattended: boolean,
  { forwardedRequest = false, refresh = false } = {},
): GithubAppSettings | undefined {
  if (keyFile === undefined && clientId === undefined && slug === undefined)
    return undefined;
  if (!keyFile || !clientId || !slug)
    throw new Error(
      "The GitHub App writer requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug",
    );
  if (!unattended)
    throw new Error("The GitHub App writer requires --unattended");
  const permissions = refresh
    ? { command: REFRESH_PERMISSIONS, forwardedRequest: REFRESH_PERMISSIONS }
    : command && Object.hasOwn(OPERATION_PERMISSIONS, command)
      ? OPERATION_PERMISSIONS[command]
      : undefined;
  if (!permissions)
    throw new Error(
      "The GitHub App writer applies only to run, explore, review and update-branch",
    );
  if (!/^[A-Za-z0-9.]+$/u.test(clientId))
    throw new Error("--writer-app-client-id must be the App's client ID");
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(slug))
    throw new Error("--writer-app-slug must be the App's slug");
  return {
    keyFile,
    clientId,
    slug,
    permissions: forwardedRequest
      ? permissions.forwardedRequest
      : permissions.command,
  };
}

export function parseAppKey(text: string) {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(text);
  } catch {
    key = undefined;
  }
  if (key?.asymmetricKeyType !== "rsa")
    throw new Error("Writer App key file must contain one RSA private key");
  return key;
}

// The `code` of the error an installation lookup throws when the App is not installed on the repository.
export const APP_NOT_INSTALLED = "APP_NOT_INSTALLED";

const appFailure = (stage: string, repository: string, reason: string) =>
  new Error(
    `GitHub App writer ${stage} failed for ${repository}: ${reason}; no other writer identity is tried`,
  );

// GitHub accepts an App JWT whose `exp` is at most 10 minutes ahead; `iat` 60 s back absorbs clock drift.
function appJwt(key: KeyObject, clientId: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: clientId })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
}

interface Installation {
  id?: unknown;
  app_id?: unknown;
  app_slug?: unknown;
}

interface Exchange {
  token?: unknown;
  expires_at?: unknown;
  repositories?: { full_name?: unknown }[];
}

interface BotUser {
  id?: unknown;
  login?: unknown;
}

// Mints one installation token for `repository` (`owner/name`). The identity is the App's bot, `<slug>[bot]`: an
// installation token cannot read `GET /user`, so the login is the configured slug, confirmed by the installation.
// The bot's user id is read once here, so a later `commitIdentity` (`<id>+<slug>[bot]@users.noreply.github.com`)
// needs no second round trip.
export async function mintInstallationToken({
  key,
  settings: { clientId, slug, permissions },
  repository,
  fetch,
}: {
  key: KeyObject;
  settings: GithubAppSettings;
  repository: string;
  fetch: Fetch;
}) {
  let jwt: string;
  try {
    jwt = appJwt(key, clientId);
  } catch {
    throw appFailure("JWT", repository, "signing failed");
  }
  async function request<T>(
    stage: string,
    path: string,
    { bearer = jwt, ...init }: RequestInit & { bearer?: string } = {},
  ) {
    let response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${bearer}`,
          "User-Agent": "software-factory",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch {
      throw appFailure(stage, repository, "request failed");
    }
    const requestId = githubRequestId(
      response.headers.get("x-github-request-id"),
    );
    const id = requestId ? `; request-id=${requestId}` : "";
    if (response.status === 404 && stage === "installation lookup")
      throw Object.assign(
        appFailure(
          stage,
          repository,
          `the App is not installed on ${repository}${id}`,
        ),
        { code: APP_NOT_INSTALLED },
      );
    if (!response.ok)
      throw appFailure(
        stage,
        repository,
        `HTTP status ${response.status}${id}`,
      );
    try {
      return (await response.json()) as T;
    } catch {
      throw appFailure(stage, repository, "malformed response");
    }
  }
  const installation = await request<Installation | null>(
    "installation lookup",
    `/repos/${repository}/installation`,
  );
  if (!installation || !Number.isSafeInteger(installation.id))
    throw appFailure("installation lookup", repository, "malformed response");
  if (installation.app_slug !== slug)
    throw appFailure(
      "installation lookup",
      repository,
      "the installed App is not --writer-app-slug",
    );
  const exchange = await request<Exchange | null>(
    "token exchange",
    `/app/installations/${String(installation.id)}/access_tokens`,
    {
      method: "POST",
      body: JSON.stringify({
        repositories: [repository.split("/")[1]],
        permissions,
      }),
    },
  );
  const token = exchange?.token;
  const expiresAt = Date.parse(String(exchange?.expires_at));
  if (
    !exchange ||
    typeof token !== "string" ||
    !token ||
    /\s|\0/u.test(token) ||
    Number.isNaN(expiresAt)
  )
    throw appFailure("token exchange", repository, "malformed response");
  const minted = exchange.repositories;
  if (
    !Array.isArray(minted) ||
    minted.length !== 1 ||
    String(minted[0]?.full_name).toLowerCase() !== repository.toLowerCase()
  )
    throw appFailure(
      "token exchange",
      repository,
      `the token was not minted for exactly ${repository}`,
    );
  const login = `${slug}[bot]`;
  // A public profile read with the new installation token; the App JWT reaches only `/app` endpoints.
  const bot = await request<BotUser | null>(
    "bot lookup",
    `/users/${encodeURIComponent(login)}`,
    { bearer: token },
  );
  const botId = bot?.id;
  if (
    bot?.login !== login ||
    typeof botId !== "number" ||
    !Number.isSafeInteger(botId) ||
    botId <= 0
  )
    throw appFailure("bot lookup", repository, "malformed response");
  return {
    token,
    expiresAt,
    repository,
    identity: { mode: "github-app" as const, login },
    slug,
    botId,
    // The installation the token came from, as an Actions policy's actors name it (`scripts/onboard/policy.ts`).
    installationId: installation.id as number,
    ...(Number.isSafeInteger(installation.app_id)
      ? { appId: installation.app_id as number }
      : {}),
  };
}
