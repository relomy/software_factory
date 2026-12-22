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
  servedAccount,
  drifted,
  TABLE,
  TEMPLATE,
  writeDispatchToken,
} from "./onboard-fixture.ts";
import { onboard, reportPasses } from "./onboard.ts";

test("fix creates only the missing request labels, with an App installation token", async (t) => {
  const fixture = await served(t, {
    labels: ["bug", "agent:implement", "agent:review"],
  });

  const report = await onboard(repository, "fix", fixture);

  const labels = report.pieces.find(
    (entry) => entry.piece === "request-labels",
  );
  assert.equal(labels?.status, "fixed");
  assert.match(
    labels?.detail ?? "",
    /^created agent:explore, created agent:update-branch, created agent:in-progress, created agent:needs-attention, created needs-triage/u,
  );
  const writes = fixture.gh.calls.filter(({ args }) => args[0] !== "api");
  const creates = writes.filter(({ args }) => args[0] === "label");
  assert.deepEqual(
    creates.map(({ args }) => args),
    TABLE.filter(
      ({ name }) => !["agent:implement", "agent:review"].includes(name),
    ).map(({ name, color, description }) => [
      "label",
      "create",
      name,
      "--repo",
      repository,
      "--color",
      color,
      "--description",
      description,
    ]),
    'created with the table\'s colour and description; the existing label "bug" is untouched',
  );
  for (const { env } of creates)
    assert.ok(
      fixture.app.tokens.includes(env?.GH_TOKEN ?? ""),
      "the label is created with an App installation token, through env",
    );
  const exchanges = fixture.app.requests.filter(
    ({ method }) => method === "POST",
  );
  assert.ok(
    exchanges.some(({ body }) => body?.permissions?.issues === "write"),
    "a token that may write labels was minted",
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
    "the operator's gh, no App token, the value only on stdin",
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
    "names the injected token file",
  );
  assert.match(secret?.hint ?? "", /fine-grained/u);
  assert.match(secret?.hint ?? "", /Actions: read and write/u);
  // The token file's path is left out: a home directory may itself be named relomy.
  assert.deepEqual(
    secret?.hint
      ?.replaceAll(fixture.dispatchTokenFile, "")
      .match(/relomy\/[\w-]+/gu),
    [dispatchTarget()],
    "the hint names the repository the template dispatches, and no other",
  );
  assert.match(secret?.hint ?? "", /chmod 600/u);
  assert.equal(reportPasses(report), false);
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args[0] === "secret"),
    "no secret write",
  );
});

test("a second fix run makes no writes and reports every piece present", async (t) => {
  const fixture = await served(t, { labels: [], secrets: [] });
  await writeDispatchToken(fixture.dispatchTokenFile);
  const first = await onboard(repository, "fix", fixture);
  assert.deepEqual(
    first.pieces.map(({ status }) => status),
    ["present", "present", "fixed", "fixed", "present", "present"],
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
    ],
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
    "fixed",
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
      `no token literal in ${file}`,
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

// A forwarder that differs from the template: it dispatches the old receiver, so the secret is re-set with the PR.
const STALE = TEMPLATE.replace("  pull_request_target:\n", "  pull_request:\n");
const BRANCH = "factory/onboard-forwarder";
const secretSets = ({ gh }: Pick<Awaited<ReturnType<typeof served>>, "gh">) =>
  gh.calls.filter(({ args }) => args[0] === "secret");
const piece = (report: Awaited<ReturnType<typeof onboard>>, name: string) =>
  report.pieces.find(({ piece: found }) => found === name);

test("fix replacing a differing forwarder re-sets the present secret once, after the pull request, the value on stdin", async (t) => {
  const fixture = await served(t, { forwarder: STALE });
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "forwarder-workflow")?.status, "fixed");
  const secret = piece(report, "dispatch-secret");
  assert.equal(secret?.status, "fixed");
  assert.match(secret?.detail ?? "", /re-set.*replac/u);
  assert.deepEqual(
    secretSets(fixture).map(({ args, env, input }) => ({ args, env, input })),
    [
      {
        args: ["secret", "set", "FACTORY_DISPATCH_TOKEN", "--repo", repository],
        env: undefined,
        input: token,
      },
    ],
  );
  const calls = fixture.gh.calls.map(({ args }) => args.join(" "));
  assert.ok(
    calls.findIndex((call) =>
      call.includes("--method POST repos/relomy/served/pulls"),
    ) < calls.findIndex((call) => call.startsWith("secret set")),
    "the pull request first, the secret after",
  );
  assert.equal(reportPasses(report), true);
});

for (const { name, options, tokenWritten } of [
  { name: "the forwarder matches", options: {}, tokenWritten: false },
  {
    name: "the forwarder is absent and the secret present",
    options: { forwarder: undefined },
    tokenWritten: false,
  },
  {
    name: "an onboarding pull request is open",
    options: { forwarder: STALE, pulls: [BRANCH] },
    tokenWritten: false,
  },
  {
    name: "the secret is missing and the forwarder matches",
    options: { secrets: [] },
    tokenWritten: true,
  },
]) {
  test(`fix makes ${tokenWritten ? "today's single" : "no"} secret write when ${name}`, async (t) => {
    const fixture = await served(t, options);
    await writeDispatchToken(fixture.dispatchTokenFile);

    await onboard(repository, "fix", fixture);

    assert.equal(secretSets(fixture).length, tokenWritten ? 1 : 0);
  });
}

test("fix with a differing forwarder and a missing secret makes one secret write", async (t) => {
  const fixture = await served(t, { forwarder: STALE, secrets: [] });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "dispatch-secret")?.status, "fixed");
  assert.equal(piece(report, "forwarder-workflow")?.status, "fixed");
  assert.equal(secretSets(fixture).length, 1);
});

test("fix sets no secret when the pull request push fails", async (t) => {
  const fixture = await served(t, {
    forwarder: STALE,
    fail: ["--method PUT"],
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "forwarder-workflow")?.status, "blocked");
  assert.equal(secretSets(fixture).length, 0);
  assert.equal(reportPasses(report), false);
});

test("fix with a differing forwarder and a missing secret sets no secret when the pull request push fails", async (t) => {
  const fixture = await served(t, {
    forwarder: STALE,
    secrets: [],
    fail: ["--method PUT"],
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "forwarder-workflow")?.status, "blocked");
  assert.equal(piece(report, "dispatch-secret")?.status, "missing");
  assert.equal(secretSets(fixture).length, 0);
  assert.deepEqual(
    fixture.gh.calls
      .filter(({ args }) => args.includes("--method"))
      .map(({ args }) => args.slice(0, 4).join(" ")),
    [
      "api --method POST repos/relomy/served/git/refs",
      "api --method PUT repos/relomy/served/contents/.github/workflows/factory-dispatch.yml",
    ],
    "only the branch and the refused commit: no pull request, no secret",
  );
  assert.deepEqual(fixture.forwarder.pulls, []);
  assert.equal(reportPasses(report), false);
});

for (const [name, write] of [
  ["absent", async () => {}],
  [
    "readable by others",
    (file: string) => writeDispatchToken(file, 0o644).then(() => {}),
  ],
  [
    "empty",
    (file: string) => writeDispatchToken(file, 0o600, "").then(() => {}),
  ],
] as const) {
  test(`fix with a differing forwarder and a token file ${name} writes nothing, no pull request either`, async (t) => {
    const fixture = await served(t, { forwarder: STALE });
    await write(fixture.dispatchTokenFile);

    const report = await onboard(repository, "fix", fixture);

    assert.equal(piece(report, "dispatch-secret")?.status, "blocked");
    assert.equal(report.stopped, true);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
    assert.deepEqual(fixture.forwarder.pulls, []);
  });
}

test("a refused secret set after the pull request opened blocks the secret and leaves the forwarder fixed", async (t) => {
  const fixture = await served(t, {
    forwarder: STALE,
    fail: ["secret set"],
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "forwarder-workflow")?.status, "fixed");
  assert.equal(piece(report, "dispatch-secret")?.status, "blocked");
  assert.equal(reportPasses(report), false);
  assert.equal(fixture.forwarder.pulls.length, 1);
});

test("the dispatch token never reaches the report, gh argv or env when a differing forwarder is replaced", async (t) => {
  const fixture = await served(t, { forwarder: STALE });
  const token = await writeDispatchToken(fixture.dispatchTokenFile);

  const report = await onboard(repository, "fix", fixture);

  assert.equal(piece(report, "dispatch-secret")?.status, "fixed");
  assert.ok(!JSON.stringify(report).includes(token), "not in the report");
  for (const { args, env } of fixture.gh.calls) {
    assert.ok(!args.join(" ").includes(token), "not in gh argv");
    assert.ok(!JSON.stringify(env ?? {}).includes(token), "not in gh env");
  }
  assert.ok(!JSON.stringify(fixture.app.requests).includes(token));
});

test("fix on one of two repositories sets the secret on that repository only", async (t) => {
  const fixture = await servedAccount(t, {
    "relomy/alpha": { forwarder: STALE },
    "relomy/bravo": { forwarder: STALE },
  });
  await writeDispatchToken(fixture.dispatchTokenFile);

  await onboard("relomy/alpha", "fix", fixture);

  assert.deepEqual(
    secretSets(fixture).map(({ args }) => args),
    [["secret", "set", "FACTORY_DISPATCH_TOKEN", "--repo", "relomy/alpha"]],
  );
  assert.deepEqual(fixture.forwarders["relomy/bravo"]?.pulls, []);
});

test("--check reads no token and makes no write for a differing forwarder", async (t) => {
  const fixture = await served(t, { forwarder: STALE });

  await onboard(repository, "check", fixture);

  assertNoWrites(fixture);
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

test("fix updates a drifted label, leaves a matching one and an outside one alone, and a second run writes nothing", async (t) => {
  const fixture = await served(t, {
    labels: [
      ...drifted({
        "needs-info": { color: "000000" },
        "agent:review": { description: "" },
      }).filter((label) => label.name !== "needs-decision"),
      { name: "bug", color: "d73a4a", description: "Something is broken" },
    ],
  });
  const writes = () =>
    fixture.gh.calls.filter(({ args }) => args[0] === "label");

  const first = await onboard(repository, "fix", fixture);

  const labels = first.pieces.find((entry) => entry.piece === "request-labels");
  assert.equal(labels?.status, "fixed");
  assert.equal(
    labels?.detail,
    "updated agent:review, updated needs-info, created needs-decision",
  );
  assert.deepEqual(
    writes().map(({ args }) => args.slice(0, 3)),
    [
      ["label", "edit", "agent:review"],
      ["label", "edit", "needs-info"],
      ["label", "create", "needs-decision"],
    ],
  );

  forgetCalls(fixture);
  const second = await onboard(repository, "fix", fixture);

  assert.equal(
    second.pieces.find((entry) => entry.piece === "request-labels")?.status,
    "present",
  );
  assert.deepEqual(writes(), []);
});

test("a failed label update is blocked and names the label", async (t) => {
  const fixture = await served(t, {
    labels: drifted({ "needs-info": { color: "000000" } }),
    fail: ["label edit needs-info"],
  });

  const report = await onboard(repository, "fix", fixture);

  const labels = report.pieces.find(
    (entry) => entry.piece === "request-labels",
  );
  assert.equal(labels?.status, "blocked");
  assert.match(labels?.detail ?? "", /needs-info: .*HTTP 403/u);
});

test("fix updates a label whose description GitHub answers as null", async (t) => {
  const fixture = await served(t, {
    labels: drifted({ "needs-info": { description: null } }),
  });

  const report = await onboard(repository, "fix", fixture);

  const labels = report.pieces.find(
    (entry) => entry.piece === "request-labels",
  );
  assert.equal(labels?.status, "fixed");
  assert.equal(labels?.detail, "updated needs-info");
});

test("a failed label create is blocked and names the label", async (t) => {
  const fixture = await served(t, {
    labels: TABLE.filter(({ name }) => name !== "needs-decision"),
    fail: ["label create needs-decision"],
  });

  const report = await onboard(repository, "fix", fixture);

  const labels = report.pieces.find(
    (entry) => entry.piece === "request-labels",
  );
  assert.equal(labels?.status, "blocked");
  assert.match(labels?.detail ?? "", /needs-decision: .*HTTP 403/u);
});

test("the fixture mirror carries the architecture topic label and a repo with it needs no change", async (t) => {
  assert.deepEqual(
    TABLE.find(({ name }) => name === "architecture"),
    {
      name: "architecture",
      color: "006b75",
      description: "Architecture review or proposal",
    },
  );
  // A repo with exactly the mirror's labels needs no change, so the module's table agrees with it.
  const fixture = await served(t, { labels: TABLE });
  const report = await onboard(repository, "fix", fixture);
  assert.equal(
    report.pieces.find((entry) => entry.piece === "request-labels")?.status,
    "present",
  );
});

test("fix creates a missing architecture label and updates a drifted one", async (t) => {
  const missing = await served(t, {
    labels: TABLE.filter(({ name }) => name !== "architecture"),
  });
  const created = await onboard(repository, "fix", missing);
  assert.equal(
    created.pieces.find((entry) => entry.piece === "request-labels")?.detail,
    "created architecture",
  );

  const drift = await served(t, {
    labels: drifted({
      architecture: { color: "000000", description: "Old words" },
    }),
  });
  const updated = await onboard(repository, "fix", drift);
  assert.equal(
    updated.pieces.find((entry) => entry.piece === "request-labels")?.detail,
    "updated architecture",
  );
});
