// The onboarding command's Actions policy row, driven over the gh fake and the GitHub App fake: check only in both
// modes except one create: a public repository with no policy for the forwarder (`onboard-policy-public.test.ts`).
import assert from "node:assert/strict";
import test from "node:test";
import { assertNoWrites, repository, served } from "./onboard-fixture.ts";
import {
  actionsPolicy,
  INSTALLATION_ID,
  OPERATOR,
} from "./onboard-policy-fixture.ts";
import { onboard, reportPasses } from "./onboard.ts";

const policyRow = (report: Awaited<ReturnType<typeof onboard>>) =>
  report.pieces.find(({ piece }) => piece === "actions-policy");

for (const mode of ["check", "fix"] as const) {
  test(`${mode} reports a policy that blocks the forwarder's pull_request_target event as blocked, with the policy's settings link and zero writes`, async (t) => {
    // A policy for the pull_request forwarder this template replaced: the old event, not the template's.
    const fixture = await served(t, {
      policies: [actionsPolicy({ events: ["issues", "pull_request"] })],
    });

    const report = await onboard(repository, mode, fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "blocked");
    assert.match(row?.detail ?? "", /policy 20712/u);
    assert.match(
      row?.detail ?? "",
      /does not allow the event pull_request_target\b/u,
    );
    assert.doesNotMatch(row?.detail ?? "", /event issues/u);
    assert.match(row?.hint ?? "", /events \(issues, pull_request_target\)/u);
    assert.match(
      row?.hint ?? "",
      /https:\/\/github\.com\/relomy\/served\/settings\/actions\/rules\/20712/u,
    );
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}

test("the policy row reads with the operator's gh and no token, and no token reaches the report", async (t) => {
  const fixture = await served(t, {
    labels: [],
    policies: [
      actionsPolicy({ events: ["issues"], actors: [{ id: 1, type: "User" }] }),
    ],
  });

  // Fix mode mints App tokens for the labels, so a token exists to leak.
  const report = await onboard(repository, "fix", fixture);

  assert.ok(fixture.app.tokens.length > 0);
  const reads = fixture.gh.calls.filter(({ args }) =>
    /actions\/policies|^api user$/u.test(args.join(" ")),
  );
  assert.deepEqual(
    reads.map(({ args }) => args.join(" ")),
    [
      "api repos/relomy/served/actions/policies --paginate --slurp",
      "api repos/relomy/served/actions/policies/20712",
      "api user",
    ],
  );
  for (const { env, input } of reads)
    assert.deepEqual({ env, input }, { env: undefined, input: undefined });
  const text = JSON.stringify(report);
  for (const token of fixture.app.tokens) assert.ok(!text.includes(token));
  for (const { args } of fixture.gh.calls)
    for (const token of fixture.app.tokens)
      assert.ok(!args.join(" ").includes(token));
  assert.equal(policyRow(report)?.status, "blocked");
});

for (const { name, actors, refused } of [
  {
    // dk_results' policy before the App was added to it.
    name: "the App",
    actors: [{ id: OPERATOR.id, type: "User" }],
    refused: /does not allow the factory-fixture installation 4242\b/u,
  },
  {
    name: "the operator",
    actors: [
      { id: INSTALLATION_ID, type: "IntegrationInstallation" },
      // Another user, and the App's id as a different kind of actor, do not stand for the operator.
      { id: 5550002, type: "User" },
      { id: OPERATOR.id, type: "Team" },
    ],
    refused: /does not allow the operator relomy \(user 5550001\)/u,
  },
]) {
  test(`check reports a policy whose actors leave out ${name} as blocked, with zero writes`, async (t) => {
    const fixture = await served(t, {
      policies: [
        actionsPolicy({ events: ["issues", "pull_request_target"], actors }),
      ],
    });

    const report = await onboard(repository, "check", fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "blocked");
    assert.match(row?.detail ?? "", refused);
    assert.doesNotMatch(row?.detail ?? "", /the event/u);
    assert.match(row?.hint ?? "", /settings\/actions\/rules\/20712/u);
    assertNoWrites(fixture);
  });
}

for (const { name, include, rules } of [
  {
    name: "events",
    include: [] as string[],
    rules: { events: ["issues", "pull_request_target"] },
  },
  {
    name: "actors",
    include: [".github/workflows/*.yml"],
    rules: {
      actors: [
        { id: OPERATOR.id, type: "User" },
        { id: INSTALLATION_ID, type: "IntegrationInstallation" },
      ],
    },
  },
]) {
  test(`check warns, still present, that an active policy restricting ${name} for the forwarder and other workflows restricts those too`, async (t) => {
    const fixture = await served(t, {
      policies: [actionsPolicy({ include, ...rules })],
    });

    const report = await onboard(repository, "check", fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "present");
    assert.match(
      row?.detail ?? "",
      /no active Actions policy blocks the forwarder; warning: policy 20712 \(policy 20712\) applies to workflows besides the forwarder/u,
    );
    assert.match(
      row?.detail ?? "",
      include.length
        ? /\(workflow paths: \.github\/workflows\/\*\.yml\)/u
        : /\(workflow paths: every workflow\)/u,
    );
    assert.match(
      row?.hint ?? "",
      /^Scope the policy's workflow path to \.github\/workflows\/factory-dispatch\.yml alone, in the browser, so its rules stop restricting other workflows: https:\/\/github\.com\/relomy\/served\/settings\/actions\/rules\/20712$/u,
    );
    assert.equal(reportPasses(report), true);
    assertNoWrites(fixture);
  });
}

test("check adds the scope warning to a blocked row for a policy that also applies to other workflows", async (t) => {
  const fixture = await served(t, {
    policies: [actionsPolicy({ include: ["~ALL"], events: ["issues"] })],
  });

  const row = policyRow(await onboard(repository, "check", fixture));

  assert.equal(row?.status, "blocked");
  assert.match(
    row?.detail ?? "",
    /does not allow the event pull_request_target; warning: policy 20712 .*applies to workflows besides the forwarder/u,
  );
  assert.match(
    row?.hint ?? "",
    /Scope the policy's workflow path to \.github\/workflows\/factory-dispatch\.yml alone/u,
  );
});

test("check reports a policies read GitHub refuses as blocked, with the Actions settings to review", async (t) => {
  const fixture = await served(t, {
    policies: [actionsPolicy({ events: ["issues"] })],
    fail: ["actions/policies"],
  });

  const report = await onboard(repository, "check", fixture);

  const row = policyRow(report);
  assert.equal(row?.status, "blocked");
  assert.match(row?.detail ?? "", /reading the Actions policies: .*HTTP 403/u);
  assert.match(
    row?.hint ?? "",
    /https:\/\/github\.com\/relomy\/served\/settings, then Actions, then Policies/u,
  );
  assertNoWrites(fixture);
});

for (const { name, policies } of [
  { name: "no policy", policies: [] },
  {
    // dk_results' policy after the switch: the template's events, and the operator and the App installation.
    name: "a permissive policy",
    policies: [
      actionsPolicy({
        events: ["issues", "pull_request_target"],
        actors: [
          { id: OPERATOR.id, type: "User" },
          { id: INSTALLATION_ID, type: "IntegrationInstallation" },
        ],
      }),
    ],
  },
  {
    // The fake App's id, spelled out: the App itself, not its installation, as the allowed actor.
    name: "a policy that allows the App by its id",
    policies: [
      actionsPolicy({
        actors: [
          { id: OPERATOR.id, type: "User" },
          { id: 777, type: "App" },
        ],
      }),
    ],
  },
  {
    name: "a blocking policy that only evaluates",
    policies: [actionsPolicy({ enforcement: "evaluate", events: ["issues"] })],
  },
  {
    // It restricts nothing, so its breadth blocks no other workflow.
    name: "a policy for every workflow with no rules",
    policies: [actionsPolicy({ include: ["~ALL"] })],
  },
  {
    name: "a blocking policy for other workflows",
    policies: [
      actionsPolicy({ include: [".github/workflows/ci.yml"], events: [] }),
      actionsPolicy({
        id: 20713,
        include: ["~ALL"],
        exclude: [".github/workflows/factory-*.yml"],
        events: [],
      }),
    ],
  },
]) {
  test(`check reports ${name} as present, with zero writes`, async (t) => {
    const fixture = await served(t, { policies });

    const report = await onboard(repository, "check", fixture);

    assert.equal(policyRow(report)?.status, "present");
    assert.equal(policyRow(report)?.hint, undefined);
    assert.equal(reportPasses(report), true);
    assertNoWrites(fixture);
  });
}
