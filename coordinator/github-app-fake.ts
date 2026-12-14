// A fake GitHub App API for tests: an injected `fetch` that never reaches the network. It verifies each App JWT
// (RS256 signature against the test key pair's public key; `iat` 60 s back, `exp` at most 10 minutes after `iat`,
// `iss` the client ID) and records what it could not verify in `violations`, answers the installation lookup for
// the repositories the App is installed on, and exchanges the JWT for a stateless-format installation token
// (`ghs_<appid>_<JWT-like>`, with `.` and `-`) and its `expires_at`. The bot user lookup must carry a minted token,
// not a JWT.
import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface FakeGithubAppOptions {
  /** Repositories (`owner/name`) the App is installed on. */
  installedOn?: readonly string[];
  /** The `app_slug` the installation lookup reports, when it differs from the configured slug. */
  installationSlug?: string;
  /** A failing status for every installation lookup. */
  installationStatus?: number;
  /** A failing status for every token exchange. */
  exchangeStatus?: number;
  /** The repository list the exchange reports, instead of the requested repository. */
  exchangeRepositories?: readonly string[];
  /** The `expires_at` of every minted token (default one hour ahead). */
  expiresAt?: string;
  /** A failing status for every bot user lookup. */
  botStatus?: number;
  /** GitHub's `x-github-request-id` on every response; none by default. */
  requestId?: string;
  /** The token every exchange returns, for tests whose stand-in transports must know it in advance; by default each
   * exchange mints a fresh stateless-format token. */
  token?: string;
}

export interface FakeAppRequest {
  method: string;
  path: string;
  body?: { repositories?: string[]; permissions?: Record<string, string> };
}

const INSTALLATION_ID = 4242;

export function fakeGithubApp(options: FakeGithubAppOptions = {}) {
  const clientId = "Iv23fixtureclient";
  const slug = "factory-fixture";
  const appId = 777;
  const botId = 990777;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  // GitHub issues App keys as PKCS#1 PEM.
  const keyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const requests: FakeAppRequest[] = [];
  const violations: string[] = [];
  const jwts: string[] = [];
  const tokens: string[] = [];
  const installedOn = options.installedOn ?? [];
  let account = "";

  const respond = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        ...(options.requestId === undefined
          ? {}
          : { "x-github-request-id": options.requestId }),
      },
    });

  function verifyJwt(jwt: string) {
    const [header, payload, signature] = jwt.split(".");
    if (!header || !payload || !signature)
      return violations.push("malformed JWT");
    const now = Math.floor(Date.now() / 1000);
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as { iat?: number; exp?: number; iss?: string };
    const { alg } = JSON.parse(
      Buffer.from(header, "base64url").toString("utf8"),
    ) as { alg?: string };
    if (alg !== "RS256") violations.push(`alg ${alg}`);
    if (
      !verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      )
    )
      violations.push("signature");
    if (claims.iss !== clientId) violations.push("iss");
    if (typeof claims.iat !== "number" || Math.abs(claims.iat - (now - 60)) > 5)
      violations.push("iat");
    if (
      typeof claims.exp !== "number" ||
      typeof claims.iat !== "number" ||
      claims.exp - claims.iat > 600 ||
      claims.exp <= now
    )
      violations.push("exp");
    return undefined;
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as FakeAppRequest["body"])
        : undefined;
    const path = decodeURIComponent(url.pathname);
    requests.push({ method, path, ...(body ? { body } : {}) });
    if (url.origin !== "https://api.github.com")
      violations.push(`origin ${url.origin}`);
    const authorization = new Headers(init?.headers).get("authorization");
    const bearer = authorization?.replace(/^Bearer /u, "") ?? "";
    const user = /^\/users\/([^/]+)$/u.exec(path);
    if (method === "GET" && user) {
      if (!tokens.includes(bearer)) violations.push("bot lookup credential");
      if (options.botStatus)
        return respond(options.botStatus, { message: "Failure" });
      if (user[1] !== `${slug}[bot]`)
        return respond(404, { message: "Not Found" });
      return respond(200, { login: user[1], id: botId, type: "Bot" });
    }
    jwts.push(bearer);
    verifyJwt(bearer);
    const lookup = /^\/repos\/([^/]+)\/([^/]+)\/installation$/u.exec(
      url.pathname,
    );
    if (method === "GET" && lookup) {
      if (options.installationStatus)
        return respond(options.installationStatus, { message: "Failure" });
      const repository = `${lookup[1]}/${lookup[2]}`.toLowerCase();
      if (!installedOn.some((name) => name.toLowerCase() === repository))
        return respond(404, { message: "Not Found" });
      account = lookup[1]!;
      return respond(200, {
        id: INSTALLATION_ID,
        app_id: appId,
        app_slug: options.installationSlug ?? slug,
        account: { login: account },
      });
    }
    if (
      method === "POST" &&
      url.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`
    ) {
      if (options.exchangeStatus)
        return respond(options.exchangeStatus, { message: "Failure" });
      const token =
        options.token ??
        `ghs_${appId}_${randomBytes(18).toString("base64url")}-a.${randomBytes(30).toString("base64url")}-b.${randomBytes(24).toString("base64url")}`;
      tokens.push(token);
      const repositories =
        options.exchangeRepositories ??
        (body?.repositories ?? []).map((name) => `${account}/${name}`);
      return respond(201, {
        token,
        expires_at:
          options.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
        permissions: body?.permissions,
        repository_selection: "selected",
        repositories: repositories.map((fullName) => ({
          full_name: fullName,
          name: fullName.split("/")[1],
        })),
      });
    }
    return respond(404, { message: "Not Found" });
  };

  return {
    fetch,
    clientId,
    slug,
    login: `${slug}[bot]`,
    botId,
    keyPem,
    requests,
    violations,
    jwts,
    tokens,
    /** Writes the App key into an owner-only private directory and returns its path. */
    async writeKey(directory: string, name = "app-key.pem") {
      const file = join(directory, name);
      await writeFile(file, keyPem, { mode: 0o600 });
      return file;
    },
  };
}
