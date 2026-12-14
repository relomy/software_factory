// `--refresh-secrets` when a repository cannot be assessed, or its forwarder differs from the template: each
// repository is decided on its own, over the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";
import { runOnboardCli } from "./onboard-cli.ts";
import { servedAccount, writeDispatchToken } from "./onboard-fixture.ts";
import { refreshPasses, refreshSecrets } from "./onboard.ts";

type Fixture = Awaited<ReturnType<typeof servedAccount>>;

const secretSets = ({ gh }: Fixture) =>
  gh.calls
    .filter(({ args }) => args[0] === "secret")
    .map(({ args }) => args.at(-1));

const statuses = ({
  repositories,
}: Awaited<ReturnType<typeof refreshSecrets>>) =>
  repositories.map(({ repository, onboarded, piece }) => ({
    repository,
    onboarded,
    piece: piece.piece,
    status: piece.status,
  }));

async function cli(fixture: Fixture) {
  let output = "";
  const code = await runOnboardCli(["--refresh-secrets"], {
    gh: fixture.gh,
    fetch: fixture.fetch,
    dispatchTokenFile: fixture.dispatchTokenFile,
    write: (text) => {
      output += text;
    },
  });
  return { code, output };
}

test("--refresh-secrets reports a repository it cannot assess as blocked and refreshes the others", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { fail: ["commits/HEAD"] },
    "relomy/bravo": {},
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(statuses(report), [
    {
      repository: "relomy/alpha",
      onboarded: false,
      piece: "factory-config",
      status: "blocked",
    },
    {
      repository: "relomy/bravo",
      onboarded: true,
      piece: "dispatch-secret",
      status: "fixed",
    },
  ]);
  assert.match(report.repositories[0]?.piece.detail ?? "", /HTTP 502/u);
  assert.deepEqual(secretSets(fixture), ["relomy/bravo"]);
  assert.equal(report.stopped, undefined);
  assert.ok(!refreshPasses(report));
  const run = await cli(fixture);
  assert.equal(run.code, 1);
  assert.match(run.output, /^blocked +relomy\/alpha: .*HTTP 502/mu);
});

test("--refresh-secrets leaves out an empty repository, which has no .factory.json", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { empty: true },
    "relomy/bravo": {},
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(
    statuses(report).map(({ repository }) => repository),
    ["relomy/bravo"],
  );
  assert.ok(refreshPasses(report));
});

test("--refresh-secrets re-sets the secret where the forwarder exists but differs from the template", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { forwarder: "on: push\n" },
    "relomy/bravo": {
      forwarder: "on: push\n",
      pulls: ["factory/onboard-forwarder"],
    },
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(secretSets(fixture), ["relomy/alpha", "relomy/bravo"]);
  assert.deepEqual(
    statuses(report).map(({ onboarded, status }) => ({ onboarded, status })),
    [
      { onboarded: true, status: "fixed" },
      { onboarded: true, status: "fixed" },
    ],
  );
  assert.match(
    report.repositories[0]?.piece.hint ?? "",
    /^Run npm run onboard -- relomy\/alpha to open a pull request that replaces it/u,
    "the stale forwarder is still flagged",
  );
  assert.match(
    report.repositories[1]?.piece.hint ?? "",
    /^Review and merge https:\/\/github\.com\/relomy\/bravo\/pull\/10$/u,
  );
  assert.ok(refreshPasses(report));
});

test("--refresh-secrets reports a failed App installation lookup on one repository as blocked and goes on", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { lookupStatus: 500 },
    "relomy/bravo": {},
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(statuses(report), [
    {
      repository: "relomy/alpha",
      onboarded: false,
      piece: "app-installation",
      status: "blocked",
    },
    {
      repository: "relomy/bravo",
      onboarded: true,
      piece: "dispatch-secret",
      status: "fixed",
    },
  ]);
  assert.deepEqual(secretSets(fixture), ["relomy/bravo"]);
  assert.equal(report.stopped, undefined);
  assert.ok(!refreshPasses(report));
});

test("--refresh-secrets stops before listing any repository when the App key is unreadable", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": {},
    "relomy/bravo": {},
  });
  await writeDispatchToken(fixture.dispatchTokenFile);
  await rm(fixture.keyFile);

  const report = await refreshSecrets(fixture);

  assert.equal(report.stopped?.piece, "app-installation");
  assert.equal(report.stopped?.status, "blocked");
  assert.match(report.stopped?.hint ?? "", /FACTORY_APP_KEY_FILE/u);
  assert.deepEqual(report.repositories, []);
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args.join(" ").includes("user/repos")),
    "no repository listed",
  );
  assert.deepEqual(secretSets(fixture), []);
  assert.ok(!refreshPasses(report));
});

test("--refresh-secrets assesses no repository whose name the receiver would refuse", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": {},
    "-bad/x": {},
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await refreshSecrets(fixture);

  assert.deepEqual(
    statuses(report).map(({ repository }) => repository),
    ["relomy/alpha"],
  );
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args.join(" ").includes("-bad")),
    "never read or written",
  );
  assert.ok(
    !fixture.app.requests.some(({ path }) => path.includes("-bad")),
    "never looked up",
  );
});
