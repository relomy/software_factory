// The GitHub App writer source behind `openWriterSession`, over a fake GitHub App API (`github-app-fake.ts`): the token
// it mints and where that token goes, the identity it establishes, and the refusals before any GitHub access.
// Its fail-closed GitHub failures are in `writer-session-github-app-failures.test.ts`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { appFixture } from "./writer-session-fixtures.ts";

test("an unattended Explore mints a repository-scoped installation token and writes with it as the App's bot", async (t) => {
  const f = await appFixture(t);
  const session = await f.access();
  assert.deepEqual(f.app.violations, []);
  assert.deepEqual(
    f.app.requests.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /repos/example/fixture/installation",
      "POST /app/installations/4242/access_tokens",
      "GET /users/factory-fixture[bot]",
    ],
  );
  // Read once at mint, for a later `commitIdentity`: never parsed back out of the login.
  assert.deepEqual(session.app, {
    repository: "example/fixture",
    slug: "factory-fixture",
    botId: f.app.botId,
  });
  assert.deepEqual(f.app.requests[1]!.body, {
    repositories: ["fixture"],
    permissions: { contents: "read", issues: "write" },
  });
  const [token] = f.app.tokens;
  assert.deepEqual(await session.identity(), {
    mode: "github-app",
    login: "factory-fixture[bot]",
  });
  assert.equal(session.secrets()[0], token);
  assert.equal(
    session.gitAccess!.env.GIT_CONFIG_VALUE_2,
    `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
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
      },
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Restore the key file serially between cases.
    await chmod(f.keyFile, 0o600);
  }
  assert.deepEqual(f.app.requests, []);
  assert.deepEqual(f.calls, []);
});

test("the checkout refresh is no coordinator command: a command line naming it mints nothing", async (t) => {
  const f = await appFixture(t);
  await assert.rejects(
    f.access(f.request("refresh")),
    /applies only to run, explore, review and update-branch/u,
  );
  await assert.rejects(
    main(f.request("refresh"), { gh: f.gh, fetch: f.app.fetch }),
    /applies only to run, explore, review and update-branch/u,
  );
  assert.deepEqual(f.app.requests, []);
  assert.deepEqual(f.calls, []);
});

for (const command of ["run", "explore", "review", "update-branch"])
  test(`an unattended ${command} still mints its own permissions, never the refresh's`, async (t) => {
    const f = await appFixture(t);
    await f.access(f.request(command));
    assert.deepEqual(
      f.app.requests.find(({ path }) => path.endsWith("/access_tokens"))?.body
        ?.permissions,
      command === "explore"
        ? { contents: "read", issues: "write" }
        : { contents: "write", pull_requests: "write", issues: "write" },
    );
  });

test("App writer flags on unsupported or attended commands, or incomplete, are refused before any access", async (t) => {
  const f = await appFixture(t);
  const withoutUnattended = f.request().filter((arg) => arg !== "--unattended");
  const withoutSlug = f.request().slice(0, -2);
  for (const [args, refusal] of [
    [
      f.request("abandon"),
      /applies only to run, explore, review and update-branch/u,
    ],
    [withoutUnattended, /requires --unattended/u],
    [
      f.request().slice(0, 8),
      /^Error: --unattended requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug$/u,
    ],
    [
      withoutSlug,
      /requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug/u,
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

test("each writer process mints its own token, so a resumed run never reuses an earlier one", async (t) => {
  const f = await appFixture(t);
  const first = await f.access();
  const resumed = await f.access();
  assert.equal(f.app.tokens.length, 2);
  assert.notEqual(f.app.tokens[0], f.app.tokens[1]);
  assert.equal(first.secrets()[0], f.app.tokens[0]);
  assert.equal(resumed.secrets()[0], f.app.tokens[1]);
  assert.deepEqual(await resumed.identity(), await first.identity());
});

test("an attended request with no App configuration passes through without a credential, App call or gh call", async (t) => {
  const f = await appFixture(t);
  const args = f.request().slice(0, 7);
  const session = await f.access(args);
  assert.deepEqual(session.args, args);
  assert.equal(session.gitAccess, undefined);
  assert.deepEqual(f.app.requests, []);
  assert.deepEqual(f.calls, []);
});
