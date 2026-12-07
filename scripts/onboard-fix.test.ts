// The onboarding command's fix mode: it creates missing request labels with the App and sets the dispatch secret
// with the operator's gh, driven over the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  assertNoWrites,
  dispatchTarget,
  forgetCalls,
  repository,
  served,
  writeDispatchToken,
} from "./onboard-fixture.ts";
import { onboard, reportPasses } from "./onboard.ts";

test("fix creates only the missing request labels, with an App installation token", async (t) => {
  const fixture = await served(t, {
    labels: ["bug", "agent:implement", "agent:review"],
  });

  const report = await onboard(repository, "fix", fixture);

  const labels = report.pieces.find(({ piece }) => piece === "request-labels");
  assert.equal(labels?.status, "fixed");
  assert.match(
    labels?.detail ?? "",
    /created agent:explore, agent:in-progress, agent:needs-attention/u
  );
  const writes = fixture.gh.calls.filter(({ args }) => args[0] !== "api");
  const creates = writes.filter(({ args }) => args[0] === "label");
  assert.deepEqual(
    creates.map(({ args }) => args),
    ["agent:explore", "agent:in-progress", "agent:needs-attention"].map(
      (name) => ["label", "create", name, "--repo", repository]
    ),
    "create only: no label is renamed, edited or deleted"
  );
  for (const { env } of creates)
    assert.ok(
      fixture.app.tokens.includes(env?.GH_TOKEN ?? ""),
      "the label is created with an App installation token, through env"
    );
  const exchanges = fixture.app.requests.filter(
    ({ method }) => method === "POST"
  );
  assert.ok(
    exchanges.some(({ body }) => body?.permissions?.issues === "write"),
    "a token that may write labels was minted"
  );
  assert.deepEqual(fixture.app.violations, []);
});

test("fix sets the dispatch secret from the shared token file with the operator's gh, the value on stdin", async (t) => {
  const fixture = await served(t, { secrets: [] });
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  const secret = report.pieces.find(({ piece }) => piece === "dispatch-secret");
  assert.equal(secret?.status, "fixed");
  const sets = fixture.gh.calls.filter(({ args }) => args[0] === "secret");
  assert.deepEqual(
    sets.map(({ args, env, input }) => ({ args, env, input })),
    [
      {
        args: ["secret", "set", "FACTORY_DISPATCH_TOKEN", "--repo", repository],
        env: undefined,
        input: token,
      },
    ],
    "the operator's gh, no App token, the value only on stdin"
  );
});

test("fix explains how to create a missing dispatch token file and stops, with no secret write", async (t) => {
  const fixture = await served(t, { secrets: [] });

  const report = await onboard(repository, "fix", fixture);

  const secret = report.pieces.find(({ piece }) => piece === "dispatch-secret");
  assert.equal(secret?.status, "blocked");
  assert.equal(
    secret?.detail,
    `${fixture.dispatchTokenFile} does not exist`,
    "names the injected token file"
  );
  assert.match(secret?.hint ?? "", /fine-grained/u);
  assert.match(secret?.hint ?? "", /Actions: read and write/u);
  // The token file's path is left out: a home directory may itself be named relomy.
  assert.deepEqual(
    secret?.hint
      ?.replaceAll(fixture.dispatchTokenFile, "")
      .match(/relomy\/[\w-]+/gu),
    [dispatchTarget()],
    "the hint names the repository the template dispatches, and no other"
  );
  assert.match(secret?.hint ?? "", /chmod 600/u);
  assert.equal(reportPasses(report), false);
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args[0] === "secret"),
    "no secret write"
  );
});

test("a second fix run makes no writes and reports every piece present", async (t) => {
  const fixture = await served(t, { labels: [], secrets: [] });
  await writeDispatchToken(fixture.dispatchTokenFile);
  const first = await onboard(repository, "fix", fixture);
  assert.deepEqual(
    first.pieces.map(({ status }) => status),
    ["present", "present", "fixed", "fixed", "present", "present"]
  );
  forgetCalls(fixture);

  const second = await onboard(repository, "fix", fixture);

  assert.deepEqual(
    second.pieces.map(({ piece, status }) => ({ piece, status })),
    [
      { piece: "app-installation", status: "present" },
      { piece: "factory-config", status: "present" },
      { piece: "request-labels", status: "present" },
      { piece: "dispatch-secret", status: "present" },
      { piece: "forwarder-workflow", status: "present" },
      { piece: "actions-policy", status: "present" },
    ]
  );
  assert.equal(reportPasses(second), true);
  assertNoWrites(fixture);
});

test("fix makes no write when a precondition stops it", async (t) => {
  const fixture = await served(t, {
    app: { installedOn: [] },
    labels: [],
    secrets: [],
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(report.stopped, true);
  assert.equal(reportPasses(report), false);
  assertNoWrites(fixture);
});

test("the dispatch token never reaches the report, gh argv or the App, and no fixture holds one", async (t) => {
  const fixture = await served(t, { secrets: [] });
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(
    report.pieces.find(({ piece }) => piece === "dispatch-secret")?.status,
    "fixed"
  );
  assert.ok(!JSON.stringify(report).includes(token), "not in the report");
  for (const { args, env } of fixture.gh.calls) {
    assert.ok(!args.join(" ").includes(token), "not in gh argv");
    assert.ok(!JSON.stringify(env ?? {}).includes(token), "not in gh env");
  }
  assert.ok(!JSON.stringify(fixture.app.requests).includes(token));
  for (const file of [
    "onboard-fixture.ts",
    "onboard-fix.test.ts",
    "onboard-cli.test.ts",
    "onboard.test.ts",
    "onboard-forwarder.test.ts",
    "onboard/factory-dispatch.yml",
  ])
    assert.doesNotMatch(
      // oxlint-disable-next-line eslint/no-await-in-loop -- A handful of small files.
      await readFile(new URL(file, import.meta.url), "utf8"),
      /(?:github_pat|ghp)_[\w]{20,}/u,
      `no token literal in ${file}`
    );
});

test("a failed write blocks its piece and names what was done", async (t) => {
  const fixture = await served(t, {
    labels: ["agent:implement"],
    secrets: [],
    fail: ["label create agent:review", "secret set"],
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  const [labels, secret] = report.pieces.slice(2);
  assert.equal(labels?.status, "blocked");
  assert.match(labels?.detail ?? "", /created agent:explore; /u);
  assert.match(labels?.detail ?? "", /agent:review: .*HTTP 403/u);
  assert.match(labels?.hint ?? "", /run the command again/u);
  assert.equal(secret?.status, "blocked");
  assert.match(secret?.detail ?? "", /HTTP 403/u);
  assert.equal(reportPasses(report), false);
});

test("fix refuses a dispatch token file other accounts can read, with no secret write", async (t) => {
  const fixture = await served(t, { secrets: [] });
  await writeDispatchToken(fixture.dispatchTokenFile, 0o644);

  const report = await onboard(repository, "fix", fixture);

  const secret = report.pieces.find(({ piece }) => piece === "dispatch-secret");
  assert.equal(secret?.status, "blocked");
  assert.match(secret?.detail ?? "", /mode 0644/u);
  assert.match(secret?.hint ?? "", /chmod 600/u);
  assert.ok(!fixture.gh.calls.some(({ args }) => args[0] === "secret"));
});

test("fix refuses a dispatch token file the owner's group can read, with no secret write", async (t) => {
  const fixture = await served(t, { secrets: [] });
  await writeDispatchToken(fixture.dispatchTokenFile, 0o640);

  const report = await onboard(repository, "fix", fixture);

  const secret = report.pieces.find(({ piece }) => piece === "dispatch-secret");
  assert.equal(secret?.status, "blocked");
  assert.match(secret?.detail ?? "", /mode 0640/u);
  assert.ok(!fixture.gh.calls.some(({ args }) => args[0] === "secret"));
});

test("fix without the dispatch token file makes no write at all: no label, no pull request", async (t) => {
  const fixture = await served(t, {
    labels: [],
    secrets: [],
    forwarder: undefined,
  });

  const report = await onboard(repository, "fix", fixture);

  const secret = report.pieces.find(({ piece }) => piece === "dispatch-secret");
  assert.equal(secret?.status, "blocked");
  assert.match(secret?.hint ?? "", /personal-access-tokens\/new.*chmod 600/u);
  assert.equal(report.stopped, true);
  assert.equal(reportPasses(report), false);
  assertNoWrites(fixture);
  assert.deepEqual(fixture.forwarder.pulls, [], "no pull request opened");
});

for (const { name, options, hint } of [
  {
    name: "the App not installed",
    options: { app: { installedOn: [] } },
    hint: /installations\/new/u,
  },
  {
    name: "no .factory.json",
    options: { config: undefined },
    hint: /target-repos\.md/u,
  },
]) {
  test(`fix reports ${name}, which it cannot fix, as blocked with its hint`, async (t) => {
    const fixture = await served(t, options);
    await writeDispatchToken(fixture.dispatchTokenFile);

    const report = await onboard(repository, "fix", fixture);

    const last = report.pieces.at(-1);
    assert.equal(last?.status, "blocked");
    assert.match(last?.hint ?? "", hint);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}
