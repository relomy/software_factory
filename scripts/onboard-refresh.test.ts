// `--refresh-secrets`: the dispatch secret re-set on every Served repository with a forwarder, over the operator's
// repositories, the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runOnboardCli } from "./onboard-cli.ts";
import { servedAccount, writeDispatchToken } from "./onboard-fixture.ts";
import { refreshPasses, refreshSecrets } from "./onboard.ts";

const WITH_FORWARDER = "relomy/alpha";
const WITHOUT_FORWARDER = "relomy/bravo";
const NO_CONFIG = "relomy/charlie";
const NO_APP = "relomy/delta";
const ARCHIVED = "relomy/echo";

function account(t: TestContext) {
  return servedAccount(t, {
    [WITH_FORWARDER]: {},
    [WITHOUT_FORWARDER]: { forwarder: undefined },
    [NO_CONFIG]: { config: undefined },
    [NO_APP]: { installed: false },
    [ARCHIVED]: { archived: true },
  });
}

const secretSets = ({ gh }: Awaited<ReturnType<typeof account>>) =>
  gh.calls.filter(({ args }) => args[0] === "secret");

test("--refresh-secrets re-sets the secret only on Served repositories with a forwarder", async (t) => {
  const fixture = await account(t);
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(
    secretSets(fixture).map(({ args, input }) => ({ args, input })),
    [
      {
        args: [
          "secret",
          "set",
          "FACTORY_DISPATCH_TOKEN",
          "--repo",
          WITH_FORWARDER,
        ],
        input: token,
      },
    ],
    "re-set although it was already set, the value on stdin"
  );
  assert.deepEqual(
    report.repositories.map(({ repository, onboarded, piece }) => ({
      repository,
      onboarded,
      piece: piece.piece,
      status: piece.status,
    })),
    [
      {
        repository: WITH_FORWARDER,
        onboarded: true,
        piece: "dispatch-secret",
        status: "fixed",
      },
      {
        repository: WITHOUT_FORWARDER,
        onboarded: false,
        piece: "forwarder-workflow",
        status: "missing",
      },
    ],
    "unserved repositories are left out"
  );
  assert.equal(report.stopped, undefined);
  assert.ok(refreshPasses(report));
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args.join(" ").includes(ARCHIVED)),
    "an archived repository is not assessed"
  );
  assert.ok(!JSON.stringify(report).includes(token));
  for (const { args } of fixture.gh.calls)
    assert.ok(!args.join(" ").includes(token), "the token is never in argv");
  assert.deepEqual(fixture.app.violations, []);
});

test("--refresh-secrets without the token file explains how to create it and stops before listing or writing", async (t) => {
  const fixture = await account(t);

  const report = await refreshSecrets(fixture);

  assert.equal(report.stopped?.piece, "dispatch-secret");
  assert.equal(report.stopped?.status, "blocked");
  assert.match(report.stopped?.detail ?? "", /dispatch-token does not exist/u);
  assert.match(
    report.stopped?.hint ?? "",
    /personal-access-tokens\/new.*chmod 600/u
  );
  assert.deepEqual(report.repositories, []);
  assert.deepEqual(fixture.gh.calls, [], "nothing listed, nothing written");
  assert.ok(!refreshPasses(report));
});

test("--refresh-secrets reports a refused secret as blocked and refreshes the other repositories", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { fail: ["secret set"] },
    "relomy/bravo": {},
  });
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(
    report.repositories.map(({ repository, piece }) => [
      repository,
      piece.status,
    ]),
    [
      ["relomy/alpha", "blocked"],
      ["relomy/bravo", "fixed"],
    ]
  );
  assert.ok(!refreshPasses(report));
  assert.ok(!JSON.stringify(report).includes(token));
});

test("--refresh-secrets stops when the App installation lookup is blocked, since no repository is known served", async (t) => {
  const fixture = await servedAccount(
    t,
    { "relomy/alpha": {}, "relomy/bravo": {} },
    { installationStatus: 500 }
  );
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.equal(report.stopped?.piece, "app-installation");
  assert.equal(report.stopped?.status, "blocked");
  assert.deepEqual(report.repositories, []);
  assert.deepEqual(secretSets(fixture), []);
  assert.ok(!refreshPasses(report));
});

async function cli(
  fixture: Awaited<ReturnType<typeof account>>,
  args: string[]
) {
  let output = "";
  const code = await runOnboardCli(args, {
    gh: fixture.gh,
    fetch: fixture.fetch,
    dispatchTokenFile: fixture.dispatchTokenFile,
    write: (text) => {
      output += text;
    },
  });
  return { code, output };
}

test("npm run onboard -- --refresh-secrets prints each Served repository and exits zero with nothing blocked", async (t) => {
  const fixture = await account(t);
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const { code, output } = await cli(fixture, ["--refresh-secrets"]);

  assert.equal(code, 0);
  assert.match(output, /^fixed +relomy\/alpha: FACTORY_DISPATCH_TOKEN set/mu);
  assert.match(
    output,
    /^not onboarded relomy\/bravo: \.github\/workflows\/factory-dispatch\.yml does not exist\n +fix: Run npm run onboard -- relomy\/bravo/mu
  );
  for (const unserved of [NO_CONFIG, NO_APP, ARCHIVED])
    assert.ok(!output.includes(unserved), `${unserved} is not served`);
  assert.ok(!output.includes(token));
  const json = await cli(fixture, ["--refresh-secrets", "--json"]);
  assert.equal(
    (JSON.parse(json.output) as { mode: string }).mode,
    "refresh-secrets"
  );
  assert.ok(!json.output.includes(token));
});

test("npm run onboard -- --refresh-secrets exits non-zero when stopped, and takes no repository or --check", async (t) => {
  const fixture = await account(t);

  const stopped = await cli(fixture, ["--refresh-secrets"]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.output, /^blocked +dispatch-secret: .*does not exist/mu);
  assert.match(stopped.output, /^stopped: /mu);
  const usage = await Promise.all(
    [
      ["--refresh-secrets", "relomy/alpha"],
      ["--refresh-secrets", "--check"],
    ].map((args) => cli(fixture, args))
  );
  assert.deepEqual(
    usage.map(({ code }) => code),
    [2, 2]
  );
});
