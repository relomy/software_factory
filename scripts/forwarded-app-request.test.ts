// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { openWriterSession } from "../coordinator/cli.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { writerFixture } from "../coordinator/writer-access-fixtures.ts";
import { prepareForwardedRequest } from "./forwarded-request.ts";
import { git } from "./test-support/scratch-git-repo.ts";

const results = "relomy/dk_results";
const forwarded = [
  ["Dashboard", "relomy/dk_dashboard"],
  ["DK Results", results],
] as const;

// `origin` is the origin repository of the checkout already at the standard path; `null` means there is none yet.
async function request(
  t: TestContext,
  {
    options = {},
    actor = "relomy",
    repository = results,
    origin = repository,
    operation = "explore",
  }: {
    options?: FakeGithubAppOptions;
    actor?: string;
    repository?: string;
    origin?: string | null;
    operation?: string;
  } = {}
) {
  const endpoint = `repos/${repository}/issues/5`;
  const f = await writerFixture(t);
  const home = join(f.root, "home");
  const checkout = join(
    home,
    ".local/share/software-factory/checkouts",
    repository
  );
  if (origin !== null) {
    git(
      f.repo,
      "remote",
      "set-url",
      "origin",
      `https://github.com/${origin}.git`
    );
    await mkdir(dirname(checkout), { recursive: true });
    await rename(f.repo, checkout);
  }
  const app = fakeGithubApp({ installedOn: [repository], ...options });
  const keyFile = await app.writeKey(f.privateDirectory);
  const calls: string[] = [];
  const prepared: string[][] = [];
  const label = `agent:${operation}`;
  const run = (overrides: NodeJS.ProcessEnv = {}) =>
    prepareForwardedRequest(
      {
        NUMBER: "5",
        LABEL_EVENT_ID: "41",
        TARGET_REPO: repository,
        OPERATION: operation,
        HOME: home,
        FORWARDED_APP_KEY_FILE: keyFile,
        FORWARDED_APP_CLIENT_ID: app.clientId,
        FORWARDED_APP_SLUG: app.slug,
        FACTORY_CODEX_HOME: f.root,
        ...overrides,
      },
      (args, sessionOptions) =>
        openWriterSession(args, {
          ...sessionOptions,
          fetch: app.fetch,
          gh: async (argv, settings) => {
            assert.ok(app.tokens.includes(settings?.env?.GH_TOKEN ?? ""));
            const [, path] = argv;
            calls.push(
              argv.includes("DELETE") ? `DELETE ${path}` : `GET ${path}`
            );
            if (path === endpoint)
              return JSON.stringify({
                state: "open",
                labels: [{ name: label }],
                ...(operation === "review" ? { pull_request: {} } : {}),
              });
            if (path === `repos/${repository}/pulls/5`) {
              const ref = { repo: { full_name: repository } };
              return JSON.stringify({ head: ref, base: ref });
            }
            if (path === `${endpoint}/events`)
              return JSON.stringify([
                [
                  {
                    id: 41,
                    event: "labeled",
                    created_at: "2026-12-03T00:00:00Z",
                    actor: { login: actor },
                    label: { name: label },
                  },
                ],
              ]);
            if (
              path === `${endpoint}/labels/${label}` &&
              argv.includes("DELETE")
            )
              return "";
            assert.fail("unexpected forwarded request operation");
          },
        }),
      async (name, path) => {
        calls.push("prepare");
        prepared.push([name, path]);
      }
    );
  return { app, run, calls, checkout, prepared, endpoint };
}

test("A first DK Results request creates the checkout at the standard path with the canonical origin, then proceeds", async (t) => {
  const { app, run, calls, checkout, prepared, endpoint } = await request(t, {
    origin: null,
  });
  assert.equal(await run(), true);
  assert.equal(
    git(checkout, "remote", "get-url", "--all", "origin"),
    `https://github.com/${results}.git`
  );
  assert.equal(git(checkout, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.deepEqual(prepared, [[results, checkout]]);
  assert.ok(calls.includes(`DELETE ${endpoint}/labels/agent:explore`));
  assert.deepEqual(app.violations, []);
});

for (const [overrides, message] of [
  [{ HOME: undefined }, /home directory must be an absolute path/u],
  [{ HOME: "relative/home" }, /home directory must be an absolute path/u],
  [{ FACTORY_CODEX_HOME: undefined }, /Set the Codex home directory/u],
] as const)
  test(`DK Results refuses ${Object.keys(overrides).join()}=${String(Object.values(overrides)[0])} before opening a session`, async (t) => {
    const { app, run, calls } = await request(t);
    await assert.rejects(run(overrides), message);
    assert.deepEqual(app.requests, []);
    assert.deepEqual(calls, []);
  });

// The label is deleted from the request's target: an issue (Implement, Explore) needs Issues write, and a pull
// request (Review) also Pull requests write.
const issueTarget = { contents: "read", issues: "write" };
for (const [operation, permissions, scope] of [
  ["explore", issueTarget, "Contents read and Issues write"],
  ["implement", issueTarget, "Contents read and Issues write"],
  [
    "review",
    { ...issueTarget, pull_requests: "write" },
    "Contents read, Issues write and Pull requests write",
  ],
] as const)
  for (const [name, repository] of forwarded)
    test(`${name} consumes a current owner ${operation} request as the App with only ${scope}`, async (t) => {
      const { app, run, calls, endpoint } = await request(t, {
        repository,
        operation,
      });
      assert.equal(await run(), true);
      const reads = [
        `GET ${endpoint}`,
        ...(operation === "review" ? [`GET repos/${repository}/pulls/5`] : []),
        `GET ${endpoint}/events`,
      ];
      assert.deepEqual(calls, [
        ...reads,
        "prepare",
        ...reads,
        `DELETE ${endpoint}/labels/agent:${operation}`,
      ]);
      const body = app.requests.find(({ method }) => method === "POST")?.body;
      assert.deepEqual(body, {
        repositories: [repository.split("/")[1]],
        permissions,
      });
      const sent = JSON.stringify(body);
      for (const secret of [app.keyPem, ...app.jwts, ...app.tokens])
        assert.ok(!sent.includes(secret));
      assert.doesNotMatch(sent, /PRIVATE KEY|ghs_|Bearer/u);
      assert.deepEqual(app.violations, []);
    });

for (const exchangeRepositories of [
  ["relomy/other"],
  [results, "relomy/other"],
])
  test(`DK Results refuses a token for ${exchangeRepositories.join(", ")} before consuming the label`, async (t) => {
    const { run, calls } = await request(t, {
      options: { exchangeRepositories },
    });
    await assert.rejects(
      run,
      /token was not minted for exactly relomy\/dk_results/u
    );
    assert.deepEqual(calls, []);
  });

test("DK Results keeps the label when the latest actor is not the owner", async (t) => {
  const { run, calls, endpoint } = await request(t, {
    actor: "another-actor",
  });
  assert.equal(await run(), false);
  assert.deepEqual(calls, [`GET ${endpoint}`, `GET ${endpoint}/events`]);
});

test("DK Results rejects a checkout for a different GitHub repository before minting", async (t) => {
  const { app, run, calls } = await request(t, { origin: "relomy/other" });
  await assert.rejects(run, /checkout origin must match relomy\/dk_results/u);
  assert.deepEqual(app.requests, []);
  assert.deepEqual(calls, []);
});
