// `npm run onboard -- <owner/repo> [--check]`: prints the report and sets the exit code, over the gh fake and the
// GitHub App fake.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runOnboardCli } from "./onboard-cli.ts";
import {
  assertNoWrites,
  repository,
  served,
  TEMPLATE,
  writeDispatchToken,
} from "./onboard-fixture.ts";

async function cli(
  t: TestContext,
  args: string[],
  options: Parameters<typeof served>[1] = {},
  dispatchToken = false,
) {
  const fixture = await served(t, options);
  const token = dispatchToken
    ? await writeDispatchToken(fixture.dispatchTokenFile)
    : undefined;
  let output = "";
  const code = await runOnboardCli(args, {
    gh: fixture.gh,
    fetch: fixture.fetch,
    dispatchTokenFile: fixture.dispatchTokenFile,
    write: (text) => {
      output += text;
    },
  });
  return { ...fixture, code, output, token };
}

test("--check exits zero and prints every piece present for an onboarded repository", async (t) => {
  const run = await cli(t, [repository, "--check"]);

  assert.equal(run.code, 0);
  for (const piece of [
    "app-installation",
    "factory-config",
    "request-labels",
    "dispatch-secret",
    "forwarder-workflow",
  ])
    assert.match(run.output, new RegExp(`present\\s+${piece}`, "u"));
  assertNoWrites(run);
});

test("--check exits non-zero and prints the hint when a piece is missing", async (t) => {
  const run = await cli(t, [repository, "--check"], { secrets: [] });

  assert.equal(run.code, 1);
  assert.match(run.output, /missing\s+dispatch-secret/u);
  assert.match(run.output, /gh secret set FACTORY_DISPATCH_TOKEN/u);
  assertNoWrites(run);
});

test("--check exits non-zero when it stops at a precondition", async (t) => {
  const run = await cli(t, [repository, "--check"], {
    app: { installedOn: [] },
  });

  assert.equal(run.code, 1);
  assert.match(run.output, /missing\s+app-installation/u);
  assert.match(run.output, /installations\/new/u);
  assert.match(run.output, /stopped/u);
});

test("--check --json prints the report as structured JSON", async (t) => {
  const run = await cli(t, [repository, "--check", "--json"], {
    labels: [],
  });

  assert.equal(run.code, 1);
  const report = JSON.parse(run.output) as {
    repository: string;
    mode: string;
    pieces: { piece: string; status: string }[];
  };
  assert.equal(report.repository, repository);
  assert.equal(report.mode, "check");
  assert.equal(
    report.pieces.find(({ piece }) => piece === "request-labels")?.status,
    "missing",
  );
});

test("no secret value reaches the output or a gh argument", async (t) => {
  for (const args of [
    [repository, "--check"],
    [repository, "--check", "--json"],
    // Fix mode opens the forwarder pull request with an App installation token.
    [repository, "--json"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run has its own fakes.
    const run = await cli(t, args, { forwarder: undefined });
    const secrets = [...run.app.tokens, ...run.app.jwts];
    assert.ok(secrets.length > 0, "the App fake minted a token");
    const argv = run.gh.calls.map((call) => call.args.join(" ")).join("\n");
    for (const secret of secrets) {
      assert.ok(!run.output.includes(secret), "no App credential in output");
      assert.ok(!argv.includes(secret), "no App credential in gh argv");
    }
    assert.ok(!run.output.includes("PRIVATE KEY"), "no key in output");
  }
});

test("without --check it fixes what is missing, prints it fixed and exits zero", async (t) => {
  for (const args of [[repository], [repository, "--json"]]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run has its own fakes.
    const run = await cli(t, args, { labels: [], secrets: [] }, true);

    assert.equal(run.code, 0);
    assert.match(run.output, /fixed/u);
    assert.ok(
      run.token && !run.output.includes(run.token),
      "no dispatch token in output",
    );
    if (args.length === 1) {
      assert.match(run.output, /Onboarding fix for relomy\/served/u);
      assert.match(run.output, /fixed\s+request-labels/u);
      assert.match(run.output, /fixed\s+dispatch-secret/u);
    }
  }
});

test("without --check it exits non-zero when a piece is blocked", async (t) => {
  const run = await cli(t, [repository, "--json"], { secrets: [] });

  assert.equal(run.code, 1);
  const report = JSON.parse(run.output) as {
    mode: string;
    pieces: { piece: string; status: string }[];
  };
  assert.equal(report.mode, "fix");
  assert.equal(
    report.pieces.find(({ piece }) => piece === "dispatch-secret")?.status,
    "blocked",
  );
});

for (const args of [
  [],
  ["not-a-repository", "--check"],
  ["relomy/..", "--check"],
  ["relomy/.", "--check"],
  ["../x", "--check"],
  ["-relomy/served", "--check"],
  [repository, "--fix"],
  [repository, "--check", "--fix"],
]) {
  test(`refuses ${JSON.stringify(args)} before any GitHub call`, async (t) => {
    const run = await cli(t, args);

    assert.equal(run.code, 2);
    assert.match(
      run.output,
      /Usage: npm run onboard -- <owner\/repo> \[--check\] \[--json\]/u,
    );
    assert.deepEqual(run.gh.calls, []);
    assert.deepEqual(run.app.requests, []);
  });
}

test("without --check an open onboarding pull request is reported with its URL and exits zero", async (t) => {
  for (const args of [[repository], [repository, "--json"]]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run has its own fakes.
    const run = await cli(
      t,
      args,
      {
        forwarder: undefined,
        branches: { "factory/onboard-forwarder": TEMPLATE },
        pulls: ["factory/onboard-forwarder"],
      },
      true,
    );

    assert.equal(run.code, 0, "waiting on the operator is not a failure");
    assert.match(
      run.output,
      /https:\/\/github\.com\/relomy\/served\/pull\/10/u,
    );
    assertNoWrites(run);
  }
  const check = await cli(t, [repository, "--check"], {
    forwarder: undefined,
    pulls: ["factory/onboard-forwarder"],
  });
  assert.equal(check.code, 1, "--check still fails on a missing piece");
});
