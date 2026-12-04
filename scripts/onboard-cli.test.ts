// `npm run onboard -- <owner/repo> --check`: prints the report and sets the exit code, over the gh fake and the
// GitHub App fake.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runOnboardCli } from "./onboard-cli.ts";
import { assertNoWrites, repository, served } from "./onboard-fixture.ts";

async function cli(
  t: TestContext,
  args: string[],
  options: Parameters<typeof served>[1] = {}
) {
  const fixture = await served(t, options);
  let output = "";
  const code = await runOnboardCli(args, {
    gh: fixture.gh,
    fetch: fixture.fetch,
    write: (text) => {
      output += text;
    },
  });
  return { ...fixture, code, output };
}

test("--check exits zero and prints every piece present for an onboarded repository", async (t) => {
  const run = await cli(t, [repository, "--check"]);

  assert.equal(run.code, 0);
  for (const piece of [
    "app-installation",
    "factory-config",
    "request-labels",
    "dispatch-secret",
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
    "missing"
  );
});

test("no secret value reaches the output or a gh argument", async (t) => {
  for (const args of [
    [repository, "--check"],
    [repository, "--check", "--json"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run has its own fakes.
    const run = await cli(t, args);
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

for (const args of [
  [],
  ["not-a-repository", "--check"],
  [repository],
  [repository, "--check", "--fix"],
]) {
  test(`refuses ${JSON.stringify(args)} before any GitHub call`, async (t) => {
    const run = await cli(t, args);

    assert.equal(run.code, 2);
    assert.match(
      run.output,
      /Usage: npm run onboard -- <owner\/repo> --check/u
    );
    assert.deepEqual(run.gh.calls, []);
    assert.deepEqual(run.app.requests, []);
  });
}
