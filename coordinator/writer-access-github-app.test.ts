// The GitHub App writer source behind `writerAccess`, over a fake GitHub App API (`github-app-fake.ts`): the token
// it mints and where that token goes, the identity it establishes, and the failures that stop before GitHub access.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { writerAccess } from "./writer-access.mjs";
import { fakeGithubApp, type FakeGithubAppOptions } from "./github-app-fake.ts";
import { writerFixture } from "./writer-access-fixtures.ts";

interface GhCall {
  args: string[];
  env?: Record<string, string>;
}

async function appFixture(
  t: TestContext,
  options: FakeGithubAppOptions = { installedOn: ["example/fixture"] }
) {
  const f = await writerFixture(t);
  const app = fakeGithubApp(options);
  const keyFile = await app.writeKey(f.privateDirectory);
  const calls: GhCall[] = [];
  const gh = async (
    args: string[],
    { env }: { env?: Record<string, string> } = {}
  ) => {
    calls.push({ args, env });
    return "[]";
  };
  const appArgs = (key = keyFile) => [
    "--unattended",
    "--writer-app-key-file",
    key,
    "--writer-app-client-id",
    app.clientId,
    "--writer-app-slug",
    app.slug,
  ];
  const request = (command = "explore", key = keyFile) => [
    command,
    "--repo",
    f.repo,
    "--issue",
    "1",
    "--state-dir",
    f.state,
    ...appArgs(key),
  ];
  const access = (args = request()) =>
    writerAccess(args, {
      gh,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: app.fetch,
    });
  return { ...f, app, keyFile, calls, gh, request, access };
}

test("an unattended Explore mints a repository-scoped installation token and writes with it as the App's bot", async (t) => {
  const f = await appFixture(t);
  const session = await f.access();
  assert.deepEqual(f.app.violations, []);
  assert.deepEqual(
    f.app.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /repos/example/fixture/installation",
      "POST /app/installations/4242/access_tokens",
    ]
  );
  assert.deepEqual(f.app.requests[1]!.body, {
    repositories: ["fixture"],
    permissions: { contents: "read", issues: "write" },
  });
  const [token] = f.app.tokens;
  assert.deepEqual(session.identity, {
    mode: "github-app",
    login: "factory-fixture[bot]",
  });
  assert.equal(session.strictIdentity, true);
  assert.deepEqual(session.env, { FACTORY_WRITER_TOKEN: token });
  assert.equal(
    session.access!.env.GIT_CONFIG_VALUE_2,
    `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
  );
  await session.gh!(["api", "repos/example/fixture/issues/1"]);
  assert.equal(f.calls[0]!.env!.GH_TOKEN, token);
  assert.deepEqual(session.args, [
    "explore",
    "--repo",
    f.repo,
    "--issue",
    "1",
    "--state-dir",
    f.state,
  ]);
});

test("a missing, unreadable, empty, invalid or misplaced App key is refused before any GitHub access", async (t) => {
  const f = await appFixture(t);
  const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const link = join(f.privateDirectory, "link.pem");
  await symlink(f.keyFile, link);
  const directory = join(f.privateDirectory, "directory");
  await mkdir(directory, { mode: 0o700 });
  // Owner-only, so only the location rule refuses it.
  await mkdir(join(f.repo, "private"), { mode: 0o700 });
  const inRepository = join(f.repo, "private", "app-key.pem");
  await writeFile(inRepository, f.app.keyPem, { mode: 0o600 });
  for (const [path, contents, mode, refusal] of [
    [join(f.privateDirectory, "absent.pem"), undefined, undefined, /ENOENT/u],
    [link, undefined, undefined, /no symlinks/u],
    [directory, undefined, undefined, /no symlinks/u],
    [inRepository, undefined, undefined, /must be outside repositories/u],
    [f.keyFile, "", 0o600, /one RSA private key/u],
    [f.keyFile, "not a key", 0o600, /one RSA private key/u],
    [f.keyFile, ecKey, 0o600, /one RSA private key/u],
    [f.keyFile, f.app.keyPem, 0o644, /owner-only/u],
    [f.keyFile, f.app.keyPem, 0o000, /EACCES/u],
  ] as const) {
    if (contents !== undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Rewrite the one key file serially between cases.
      await writeFile(f.keyFile, contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Rewrite the one key file serially between cases.
      await chmod(f.keyFile, mode!);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case must see the key file the previous one left.
    await assert.rejects(
      f.access(f.request("explore", path)),
      (error: Error) => {
        assert.match(error.message, refusal);
        assert.ok(!error.message.includes("PRIVATE KEY"));
        return true;
      }
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Restore the key file serially between cases.
    await chmod(f.keyFile, 0o600);
  }
  assert.deepEqual(f.app.requests, []);
  assert.deepEqual(f.calls, []);
});

test("App writer flags outside an unattended Explore, or beside a token file, are refused before any access", async (t) => {
  const f = await appFixture(t);
  const withoutUnattended = f.request().filter((arg) => arg !== "--unattended");
  const withoutSlug = f.request().slice(0, -2);
  for (const [args, refusal] of [
    [f.request("run"), /applies only to explore/u],
    [f.request("review"), /applies only to explore/u],
    [f.request("repair-activity"), /applies only to explore/u],
    [withoutUnattended, /requires --unattended/u],
    [
      withoutSlug,
      /requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug/u,
    ],
    [
      [...f.request(), "--writer-token-file", f.tokenFile],
      /Choose one writer source/u,
    ],
    [
      [...f.request(), "--writer-app-slug", "other"],
      /Duplicate --writer-app-slug/u,
    ],
    [
      f.request().map((arg) => (arg === f.app.slug ? "Bad_Slug" : arg)),
      /must be the App's slug/u,
    ],
    [
      f.request().map((arg) => (arg === f.app.clientId ? "id;rm" : arg)),
      /must be the App's client ID/u,
    ],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run the refusals serially against one fake.
    await assert.rejects(f.access([...args]), refusal);
  }
  assert.deepEqual(f.app.requests, []);
  assert.deepEqual(f.calls, []);
});

for (const [name, options, refusal] of [
  [
    "a missing installation (404)",
    { installedOn: [] },
    /installation lookup failed for example\/fixture: the App is not installed on example\/fixture/u,
  ],
  [
    "a failed installation lookup",
    { installedOn: ["example/fixture"], installationStatus: 500 },
    /installation lookup failed for example\/fixture: HTTP status 500/u,
  ],
  [
    "an installation of another App",
    { installedOn: ["example/fixture"], installationSlug: "other-app" },
    /installation lookup failed for example\/fixture: the installed App is not --writer-app-slug/u,
  ],
  [
    "a refused token exchange",
    { installedOn: ["example/fixture"], exchangeStatus: 422 },
    /token exchange failed for example\/fixture: HTTP status 422/u,
  ],
  [
    "a token minted for more repositories",
    {
      installedOn: ["example/fixture"],
      exchangeRepositories: ["example/fixture", "example/other"],
    },
    /token exchange failed for example\/fixture: the token was not minted for exactly example\/fixture/u,
  ],
  [
    "a token minted for another repository",
    {
      installedOn: ["example/fixture"],
      exchangeRepositories: ["example/other"],
    },
    /the token was not minted for exactly example\/fixture/u,
  ],
] as const)
  test(`${name} fails closed with no GitHub write and no other writer identity`, async (t) => {
    const f = await appFixture(t, options);
    await assert.rejects(f.access(), (error: Error) => {
      assert.match(error.message, refusal);
      assert.match(error.message, /no other writer identity is tried$/u);
      for (const secret of [...f.app.jwts, ...f.app.tokens])
        assert.ok(!error.message.includes(secret));
      return true;
    });
    assert.deepEqual(f.app.violations, []);
    assert.deepEqual(f.calls, []);
  });

test("an unreachable App API fails closed without its error text", async (t) => {
  const f = await appFixture(t);
  await assert.rejects(
    writerAccess(f.request(), {
      gh: f.gh,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: () =>
        Promise.reject(new Error("getaddrinfo ENOTFOUND secret-detail")),
    }),
    /^Error: GitHub App writer installation lookup failed for example\/fixture: request failed; no other writer identity is tried$/u
  );
  assert.deepEqual(f.calls, []);
});

const unauthorized = () =>
  Promise.reject(Object.assign(new Error("HTTP 401"), { status: 401 }));

for (const [name, expiresAt, reason] of [
  [
    "after",
    new Date(Date.now() - 1000).toISOString(),
    "installation token expired",
  ],
  ["before", undefined, "HTTP status 401"],
] as const)
  test(`a GitHub 401 ${name} the token's expires_at reports ${reason} and stops later access`, async (t) => {
    const f = await appFixture(t, {
      installedOn: ["example/fixture"],
      expiresAt,
    });
    const session = await writerAccess(f.request(), {
      gh: unauthorized,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: f.app.fetch,
    });
    await assert.rejects(
      session.gh!(["api", "repos/example/fixture/issues/1"]),
      new RegExp(`GitHub access failed \\(${reason}\\)`, "u")
    );
    await assert.rejects(
      session.gh!(["api", "repos/example/fixture/issues/1"]),
      new RegExp(`stopped after ${reason}$`, "u")
    );
  });

test("each writer process mints its own token, so a resumed run never reuses an earlier one", async (t) => {
  const f = await appFixture(t);
  const first = await f.access();
  const resumed = await f.access();
  assert.equal(f.app.tokens.length, 2);
  assert.notEqual(f.app.tokens[0], f.app.tokens[1]);
  assert.equal(first.env!.FACTORY_WRITER_TOKEN, f.app.tokens[0]);
  assert.equal(resumed.env!.FACTORY_WRITER_TOKEN, f.app.tokens[1]);
  assert.deepEqual(resumed.identity, first.identity);
});
