// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  forwardedRequest as request,
  results,
} from "./forwarded-app-request-fixture.ts";
import { git } from "./test-support/scratch-git-repo.ts";

// Every served repository may request every operation: the two that forward today and one that never had an entry
// in the former forwarded-repo registry.
const served = [
  ["Dashboard", "relomy/dk_dashboard"],
  ["DK Results", results],
  ["A newly served repository", "relomy/nba_sheet"],
] as const;

test("A first DK Results request creates the checkout at the standard path with the canonical origin, then proceeds", async (t) => {
  const { app, run, calls, checkout, prepared, endpoint } = await request(t, {
    origin: null,
  });
  assert.equal(await run(), true);
  assert.equal(
    git(checkout, "remote", "get-url", "--all", "origin"),
    `https://github.com/${results}.git`,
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
  [
    "update-branch",
    { ...issueTarget, pull_requests: "write" },
    "Contents read, Issues write and Pull requests write",
  ],
] as const)
  for (const [name, repository] of served)
    test(`${name} consumes a current owner ${operation} request as the App with only ${scope}`, async (t) => {
      const { app, run, calls, endpoint } = await request(t, {
        repository,
        operation,
      });
      assert.equal(await run(), true);
      const reads = [
        `GET ${endpoint}`,
        ...(operation === "review" || operation === "update-branch"
          ? [`GET repos/${repository}/pulls/5`]
          : []),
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
      /token was not minted for exactly relomy\/dk_results/u,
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
