// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openWriterSession } from "../coordinator/cli.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { git, writerFixture } from "../coordinator/writer-access-fixtures.ts";
import { prepareForwardedRequest } from "./forwarded-request.ts";

const repository = "relomy/dk_results";
const endpoint = `repos/${repository}/issues/5`;

async function request(
  t: TestContext,
  options: FakeGithubAppOptions = {},
  actor = "relomy",
  origin = repository
) {
  const f = await writerFixture(t);
  git(
    f.repo,
    "remote",
    "set-url",
    "origin",
    `https://github.com/${origin}.git`
  );
  const app = fakeGithubApp({ installedOn: [repository], ...options });
  const keyFile = await app.writeKey(f.privateDirectory);
  const calls: string[] = [];
  const run = () =>
    prepareForwardedRequest(
      {
        NUMBER: "5",
        LABEL_EVENT_ID: "41",
        TARGET_REPO: repository,
        OPERATION: "explore",
        FORWARDED_CHECKOUT: f.repo,
        FORWARDED_APP_KEY_FILE: keyFile,
        FORWARDED_APP_CLIENT_ID: app.clientId,
        FORWARDED_APP_SLUG: app.slug,
        FACTORY_CODEX_HOME: f.root,
      },
      (args) =>
        openWriterSession(args, {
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
                labels: [{ name: "agent:explore" }],
              });
            if (path === `${endpoint}/events`)
              return JSON.stringify([
                [
                  {
                    id: 41,
                    event: "labeled",
                    created_at: "2026-12-03T00:00:00Z",
                    actor: { login: actor },
                    label: { name: "agent:explore" },
                  },
                ],
              ]);
            if (
              path === `${endpoint}/labels/agent:explore` &&
              argv.includes("DELETE")
            )
              return "";
            assert.fail("unexpected forwarded request operation");
          },
        }),
      async () => {
        calls.push("prepare");
      }
    );
  return { app, run, calls };
}

test("DK Results deletes a current owner request using its App credential", async (t) => {
  const { app, run, calls } = await request(t);
  assert.equal(await run(), true);
  assert.deepEqual(calls, [
    `GET ${endpoint}`,
    `GET ${endpoint}/events`,
    "prepare",
    `GET ${endpoint}`,
    `GET ${endpoint}/events`,
    `DELETE ${endpoint}/labels/agent:explore`,
  ]);
  assert.deepEqual(app.requests.find(({ method }) => method === "POST")?.body, {
    repositories: ["dk_results"],
    permissions: { contents: "read", issues: "write" },
  });
  assert.deepEqual(app.violations, []);
});

for (const exchangeRepositories of [
  ["relomy/other"],
  [repository, "relomy/other"],
])
  test(`DK Results refuses a token for ${exchangeRepositories.join(", ")} before consuming the label`, async (t) => {
    const { run, calls } = await request(t, { exchangeRepositories });
    await assert.rejects(
      run,
      /token was not minted for exactly relomy\/dk_results/u
    );
    assert.deepEqual(calls, []);
  });

test("DK Results keeps the label when the latest actor is not the owner", async (t) => {
  const { run, calls } = await request(t, {}, "another-actor");
  assert.equal(await run(), false);
  assert.deepEqual(calls, [`GET ${endpoint}`, `GET ${endpoint}/events`]);
});

test("DK Results rejects a checkout for a different GitHub repository before minting", async (t) => {
  const { app, run, calls } = await request(t, {}, "relomy", "relomy/other");
  await assert.rejects(run, /checkout origin must match relomy\/dk_results/u);
  assert.deepEqual(app.requests, []);
  assert.deepEqual(calls, []);
});
