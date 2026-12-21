// scripts/factory-checkout-refresh.ts: the factory user's software_factory checkout is fast-forwarded with an App
// installation token before the wrapper runs a command, or refused. The App API is `fakeGithubApp`, and the canonical
// origin is redirected to a local upstream, so nothing reaches the network.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openRefreshSession } from "../coordinator/cli.ts";
import {
  FactoryConfigError,
  gitFileReader,
  loadFactoryConfig,
} from "../coordinator/factory-config.ts";
import { fakeGithubApp } from "../coordinator/github-app-fake.ts";
import { writerFixture } from "../coordinator/writer-session-fixtures.ts";
import {
  FACTORY_REPOSITORY,
  runFactoryCheckoutRefresh,
} from "./factory-checkout-refresh.ts";
import {
  createMissingCheckout,
  prepareSourceCheckout,
} from "./forwarded-request.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

async function refreshFixture(t: TestContext) {
  const f = await writerFixture(t);
  const upstream = createScratchRepo(join(f.root, "upstream"));
  writeFileSync(
    join(upstream, ".factory.json"),
    JSON.stringify({ checks: ["npm test"] }),
  );
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "seed");
  const checkout = join(
    f.root,
    "factory-home/.local/share/software-factory/checkouts",
    FACTORY_REPOSITORY,
  );
  createMissingCheckout(FACTORY_REPOSITORY, checkout);
  const app = fakeGithubApp({ installedOn: [FACTORY_REPOSITORY] });
  const keyFile = await app.writeKey(f.privateDirectory);
  // The Authorization header each fetch was given, and the stderr the command line wrote.
  const headers: string[] = [];
  const errors: string[] = [];
  const refresh = (args = [checkout]) =>
    runFactoryCheckoutRefresh(
      [
        ...args,
        "--writer-app-key-file",
        keyFile,
        "--writer-app-client-id",
        app.clientId,
        "--writer-app-slug",
        app.slug,
      ],
      {
        openSession: (sessionArgs, options) =>
          openRefreshSession(sessionArgs, {
            ...options,
            fetch: app.fetch,
            gh: () => assert.fail("the refresh makes no gh call"),
          }),
        prepare: (repository, path, access, options) => {
          const count = Number(access.env.GIT_CONFIG_COUNT);
          const keys = Array.from({ length: count }, (_, index) => index);
          const header = keys.find(
            (index) =>
              access.env[`GIT_CONFIG_KEY_${index}`] ===
              "http.https://github.com/.extraHeader",
          );
          headers.push(access.env[`GIT_CONFIG_VALUE_${header}`] ?? "");
          return prepareSourceCheckout(
            repository,
            path,
            {
              ...access,
              env: {
                ...access.env,
                GIT_CONFIG_COUNT: String(count + 1),
                [`GIT_CONFIG_KEY_${count}`]: `url.${upstream}.insteadOf`,
                [`GIT_CONFIG_VALUE_${count}`]: `https://github.com/${repository}.git`,
              },
            },
            options,
          );
        },
        writeError: (text) => errors.push(text),
      },
    );
  return { app, upstream, checkout, headers, errors, refresh };
}

test("the checkout is fast-forwarded to GitHub's main with an App installation token for software_factory", async (t) => {
  const { app, upstream, checkout, headers, errors, refresh } =
    await refreshFixture(t);
  assert.equal(await refresh(), 0, errors.join(""));
  git(upstream, "commit", "--allow-empty", "-qm", "later");
  assert.equal(await refresh(), 0, errors.join(""));

  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
  assert.equal(git(checkout, "status", "--porcelain"), "");
  assert.equal(headers.length, 2);
  for (const header of headers) {
    const [, basic] = /^Authorization: Basic (.+)$/u.exec(header) ?? [];
    const credential = Buffer.from(basic ?? "", "base64").toString("utf8");
    assert.ok(
      app.tokens.map((token) => `x-access-token:${token}`).includes(credential),
    );
  }
  const exchanges = app.requests.filter(({ path }) =>
    path.endsWith("/access_tokens"),
  );
  assert.equal(exchanges.length, 2);
  // Least privilege: a fetch needs Contents read only, not the Explore request's issue write.
  for (const { body } of exchanges)
    assert.deepEqual(body, {
      repositories: ["software_factory"],
      permissions: { contents: "read" },
    });
  assert.deepEqual(app.violations, []);
  for (const token of app.tokens) assert.ok(!errors.join("").includes(token));
});

for (const [name, spoil, reason] of [
  [
    "local changes",
    (checkout: string) => writeFileSync(join(checkout, "stray"), "x"),
    /clean main checkout/u,
  ],
  [
    "a main that cannot be fast-forwarded",
    (checkout: string) =>
      git(checkout, "commit", "--allow-empty", "-qm", "local only"),
    /fast-forward/u,
  ],
] as const)
  test(`a checkout with ${name} is refused and left as it was`, async (t) => {
    const { upstream, checkout, errors, refresh } = await refreshFixture(t);
    assert.equal(await refresh(), 0, errors.join(""));
    spoil(checkout);
    git(upstream, "commit", "--allow-empty", "-qm", "later");
    const before = git(checkout, "rev-parse", "main");

    assert.equal(await refresh(), 1);
    assert.match(errors.join(""), /software_factory checkout/u);
    assert.match(errors.join(""), reason);
    assert.equal(git(checkout, "rev-parse", "main"), before);
  });

test("a fast-forward to a config field the running validator rejects is not refused", async (t) => {
  const { upstream, checkout, errors, refresh } = await refreshFixture(t);
  assert.equal(await refresh(), 0, errors.join(""));
  writeFileSync(
    join(upstream, ".factory.json"),
    JSON.stringify({ checks: ["npm test"], fieldFromTheNewCommit: true }),
  );
  git(upstream, "commit", "-qam", "new field");
  assert.equal(await refresh(), 0, errors.join(""));
  // The premise: the running validator does reject this field, so only the skipped check let the refresh through.
  await assert.rejects(
    loadFactoryConfig(
      { commit: git(checkout, "rev-parse", "HEAD") },
      { readFileAtCommit: gitFileReader({ repositoryPath: checkout }) },
    ),
    FactoryConfigError,
  );
  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
});

test("a checkout whose origin is not software_factory is refused before any token is minted", async (t) => {
  const { app, checkout, errors, refresh } = await refreshFixture(t);
  git(
    checkout,
    "remote",
    "set-url",
    "origin",
    "https://github.com/relomy/dk_results.git",
  );
  assert.equal(await refresh(), 1);
  assert.match(errors.join(""), /relomy\/software_factory/u);
  assert.deepEqual(app.tokens, []);
});

test("the origin is read through the injected git, before any token is minted", async () => {
  const errors: string[] = [];
  const reads: string[][] = [];
  const code = await runFactoryCheckoutRefresh(
    [
      "/factory/checkout",
      "--writer-app-key-file",
      "/private/key.pem",
      "--writer-app-client-id",
      "client",
      "--writer-app-slug",
      "slug",
    ],
    {
      git: (path, ...gitArgs) => {
        reads.push([path, ...gitArgs]);
        return "https://github.com/relomy/dk_results.git";
      },
      openSession: () => assert.fail("no token is minted for another origin"),
      prepare: () => assert.fail("nothing is fetched for another origin"),
      writeError: (text) => errors.push(text),
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(reads, [
    ["/factory/checkout", "remote", "get-url", "origin"],
  ]);
  assert.match(errors.join(""), /relomy\/software_factory/u);
});

test("a missing checkout path or stray argument is a usage error", async (t) => {
  const { app, checkout, errors, refresh } = await refreshFixture(t);
  assert.equal(await refresh([]), 2);
  assert.equal(await refresh(["relative/path"]), 2);
  assert.equal(await refresh([checkout, "--repo"]), 2);
  assert.match(errors.join(""), /Usage/u);
  assert.deepEqual(app.tokens, []);
});
