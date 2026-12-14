// The GitHub App writer source behind `openWriterSession` fails closed, over a fake GitHub App API (`github-app-fake.ts`):
// a failed App API call stops before any GitHub write, keeps no response text, token or JWT, and tries no other
// writer identity; a 401 after the token's `expires_at` names the expiry.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { openRefreshSession } from "./cli.ts";
import { openWriterSession } from "./writer-session.ts";
import { appFixture } from "./writer-session-fixtures.ts";

for (const [name, options, refusal] of [
  [
    "a missing installation (404)",
    { installedOn: [], requestId: "0A1B:2C3E" },
    /installation lookup failed for example\/fixture: the App is not installed on example\/fixture; request-id=0A1B:2C3E;/u,
  ],
  [
    "a failed installation lookup",
    {
      installedOn: ["example/fixture"],
      installationStatus: 500,
      requestId: "0A1B:2C3D",
    },
    /installation lookup failed for example\/fixture: HTTP status 500; request-id=0A1B:2C3D;/u,
  ],
  [
    "an installation of another App",
    { installedOn: ["example/fixture"], installationSlug: "other-app" },
    /installation lookup failed for example\/fixture: the installed App is not --writer-app-slug/u,
  ],
  [
    "a refused token exchange",
    {
      installedOn: ["example/fixture"],
      exchangeStatus: 422,
      requestId: "0A1B:2C3F",
    },
    /token exchange failed for example\/fixture: HTTP status 422; request-id=0A1B:2C3F;/u,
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
  [
    "a failed bot user lookup",
    {
      installedOn: ["example/fixture"],
      botStatus: 404,
      requestId: "0A1B:2C40",
    },
    /bot lookup failed for example\/fixture: HTTP status 404; request-id=0A1B:2C40;/u,
  ],
  [
    "a failed bot user lookup with no request ID",
    { installedOn: ["example/fixture"], botStatus: 404 },
    /bot lookup failed for example\/fixture: HTTP status 404; no other/u,
  ],
  [
    "a failed bot user lookup with a malformed request ID",
    {
      installedOn: ["example/fixture"],
      botStatus: 404,
      requestId: "synthetic secret",
    },
    /bot lookup failed for example\/fixture: HTTP status 404; no other/u,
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

test("the App writer is refused before any access when no fetch is injected", async (t) => {
  const f = await appFixture(t);
  const { gh, state: stateDirectory } = f;
  await assert.rejects(
    openWriterSession(f.request(), {
      gh,
      stateDirectory,
      preflight: undefined,
    }),
    /^Error: The GitHub App writer requires an injected fetch$/u,
  );
  assert.deepEqual(f.calls, []);
});

test("the refresh entry uses the default fetch when only gh is supplied", async (t) => {
  const f = await appFixture(t);
  t.mock.method(globalThis, "fetch", f.app.fetch);
  const session = await openRefreshSession(
    [
      ...["--repo", f.repo],
      ...["--writer-app-key-file", f.keyFile],
      ...["--writer-app-client-id", f.app.clientId],
      ...["--writer-app-slug", f.app.slug],
    ],
    { gh: f.gh },
  );
  assert.equal(session.app?.repository, "example/fixture");
  assert.deepEqual(f.app.violations, []);
});

test("an unreachable App API fails closed without its error text", async (t) => {
  const f = await appFixture(t);
  await assert.rejects(
    openWriterSession(f.request(), {
      gh: f.gh,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: () =>
        Promise.reject(new Error("getaddrinfo ENOTFOUND secret-detail")),
    }),
    /^Error: GitHub App writer installation lookup failed for example\/fixture: request failed; no other writer identity is tried$/u,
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
    const session = await openWriterSession(f.request(), {
      gh: unauthorized,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: f.app.fetch,
    });
    await assert.rejects(
      session.gh!(["api", "repos/example/fixture/issues/1"]),
      new RegExp(`GitHub access failed \\(${reason}; gh api request\\)`, "u"),
    );
    await assert.rejects(
      session.gh!(["api", "repos/example/fixture/issues/1"]),
      new RegExp(`stopped after ${reason}: gh api request$`, "u"),
    );
  });
