// The Actions policy row for a public source repository: GitHub blocks `pull_request_target` there by default since
// 2026-12-02, so the row is not present until an active policy allows it for the forwarder. A private repository
// needs no policy (`onboard-policy.test.ts`).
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

const operatorOnly = [{ id: OPERATOR.id, type: "User" }];
const everyone = [
  ...operatorOnly,
  { id: INSTALLATION_ID, type: "IntegrationInstallation" },
];
const settings =
  /https:\/\/github\.com\/relomy\/served\/settings, then Actions, then Policies/u;

for (const { name, policies } of [
  // dk_dashboard: public, no policies.
  { name: "no policy", policies: [] },
  {
    name: "only policies for other workflows",
    policies: [
      actionsPolicy({ include: [".github/workflows/ci.yml"], events: [] }),
    ],
  },
]) {
  // A policy meant for the forwarder that does not qualify is named instead, with its own link (below).
  test(`check reports a public repository with ${name} as missing, with the reason, a policy to create for the forwarder alone and the Actions settings link, and zero writes`, async (t) => {
    const fixture = await served(t, { visibility: "public", policies });

    const report = await onboard(repository, "check", fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "missing");
    assert.match(row?.detail ?? "", /public/u);
    assert.match(row?.detail ?? "", /pull_request_target/u);
    assert.doesNotMatch(row?.detail ?? "", /policy 20712/u);
    assert.match(
      row?.hint ?? "",
      /^Create a policy .*\.github\/workflows\/factory-dispatch\.yml as its only workflow path/u,
    );
    assert.match(row?.hint ?? "", settings);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}

test("check names a disabled policy for the forwarder, with why it does not qualify and its settings link, instead of asking for a new one", async (t) => {
  // ts-standard's policy 24346 as GitHub returned it on 2026-12-05.
  const fixture = await served(t, {
    visibility: "public",
    policies: [
      actionsPolicy({
        id: 24346,
        enforcement: "disabled",
        include: ["~ALL"],
        events: ["pull_request"],
        actors: everyone,
      }),
    ],
  });

  const report = await onboard(repository, "check", fixture);

  const row = policyRow(report);
  assert.equal(row?.status, "missing");
  assert.match(row?.detail ?? "", /policy 24346 \(policy 24346\)/u);
  assert.match(row?.detail ?? "", /it is disabled, not active/u);
  assert.match(
    row?.detail ?? "",
    /does not allow the event issues, the event pull_request_target/u,
  );
  assert.doesNotMatch(row?.detail ?? "", /the operator|installation 4242/u);
  assert.match(row?.hint ?? "", /^Fix the policy in the browser/u);
  assert.match(
    row?.hint ?? "",
    /\.github\/workflows\/factory-dispatch\.yml as its only workflow path/u,
  );
  assert.match(
    row?.hint ?? "",
    /https:\/\/github\.com\/relomy\/served\/settings\/actions\/rules\/24346/u,
  );
  assert.doesNotMatch(row?.hint ?? "", /Create/u);
  assert.equal(reportPasses(report), false);
  assertNoWrites(fixture);
});

for (const { name, policy, reason, not } of [
  {
    name: "a policy that evaluates",
    policy: actionsPolicy({
      enforcement: "evaluate",
      events: ["issues", "pull_request_target"],
    }),
    reason: /it is evaluate, not active/u,
    not: /does not allow|workflow paths/u,
  },
  {
    name: "an active policy for the forwarder with no event rule",
    policy: actionsPolicy({}),
    reason: /does not allow the event pull_request_target/u,
    not: /not active|workflow paths|event issues/u,
  },
  {
    name: "a policy for pull_request_target that excludes the forwarder",
    policy: actionsPolicy({
      include: ["~ALL"],
      exclude: [".github/workflows/factory-dispatch.yml"],
      events: ["issues", "pull_request_target"],
    }),
    reason:
      /its workflow paths leave out \.github\/workflows\/factory-dispatch\.yml/u,
    not: /not active|does not allow/u,
  },
  {
    name: "a disabled policy that leaves out the App",
    policy: actionsPolicy({
      enforcement: "disabled",
      events: ["issues", "pull_request_target"],
      actors: operatorOnly,
    }),
    reason: /not active.*does not allow the factory-fixture installation 4242/u,
    not: /the event/u,
  },
]) {
  test(`check names ${name} in the missing row, with why it does not qualify`, async (t) => {
    const fixture = await served(t, {
      visibility: "public",
      policies: [policy],
    });

    const row = policyRow(await onboard(repository, "check", fixture));

    assert.equal(row?.status, "missing");
    assert.match(row?.detail ?? "", /policy 20712 \(policy 20712\)/u);
    assert.match(row?.detail ?? "", reason);
    assert.doesNotMatch(row?.detail ?? "", not);
    assert.match(row?.hint ?? "", /^Fix the policy/u);
    assert.match(row?.hint ?? "", /settings\/actions\/rules\/20712/u);
    assertNoWrites(fixture);
  });
}

test("check names every policy for the forwarder that does not qualify, and leaves out policies for other workflows", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [
      actionsPolicy({ enforcement: "disabled", events: ["issues"] }),
      actionsPolicy({ id: 20713, include: [".github/workflows/ci.yml"] }),
      actionsPolicy({
        id: 20714,
        enforcement: "evaluate",
        events: ["issues", "pull_request_target"],
      }),
    ],
  });

  const row = policyRow(await onboard(repository, "check", fixture));

  assert.equal(row?.status, "missing");
  assert.match(row?.detail ?? "", /policy 20712 .*; policy 20714 /u);
  assert.doesNotMatch(row?.detail ?? "", /20713/u);
  assert.match(row?.hint ?? "", /^Fix each policy/u);
  assert.match(row?.hint ?? "", /rules\/20712 \S+rules\/20714\./u);
});

for (const mode of ["check", "fix"] as const)
  test(`${mode} reports a policy for every workflow that allows only the forwarder's events as present, warning that it blocks the other workflows`, async (t) => {
    const fixture = await served(t, {
      visibility: "public",
      policies: [
        actionsPolicy({
          include: ["~ALL"],
          events: ["issues", "pull_request_target"],
        }),
      ],
    });

    const report = await onboard(repository, mode, fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "present");
    assert.match(
      row?.detail ?? "",
      /policy 20712 \(policy 20712\) applies to workflows besides the forwarder \(workflow paths: ~ALL\)/u,
    );
    assert.match(
      row?.hint ?? "",
      /Scope the policy's workflow path to \.github\/workflows\/factory-dispatch\.yml alone/u,
    );
    assert.match(row?.hint ?? "", /settings\/actions\/rules\/20712/u);
    assert.equal(reportPasses(report), true);
    assertNoWrites(fixture);
  });

test("fix blocks a public repository whose policy for the forwarder does not qualify, as it blocks a missing installation, writing nothing for it", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [actionsPolicy({ enforcement: "disabled", events: [] })],
  });

  const report = await onboard(repository, "fix", fixture);

  const row = policyRow(report);
  assert.equal(row?.status, "blocked");
  assert.match(row?.hint ?? "", /rules\/20712/u);
  assert.equal(reportPasses(report), false);
  assertNoWrites(fixture);
});

test("fix does not block a private repository with no policy", async (t) => {
  const fixture = await served(t, { visibility: "private" });

  const report = await onboard(repository, "fix", fixture);

  assert.equal(policyRow(report)?.status, "present");
  assert.equal(reportPasses(report), true);
});

for (const mode of ["check", "fix"] as const) {
  test(`${mode} reports a public repository whose policy allows pull_request_target for the operator alone as blocked on the App`, async (t) => {
    // dk_results' policy 20712: issues and pull_request_target, actors limited to the owner.
    const fixture = await served(t, {
      visibility: "public",
      policies: [
        actionsPolicy({
          events: ["issues", "pull_request_target"],
          actors: operatorOnly,
        }),
      ],
    });

    const report = await onboard(repository, mode, fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "blocked");
    assert.match(row?.detail ?? "", /policy 20712/u);
    assert.match(
      row?.detail ?? "",
      /does not allow the factory-fixture installation 4242/u,
    );
    assert.doesNotMatch(row?.detail ?? "", /the operator/u);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}

test("a public repository whose policy allows issues and pull_request_target, with no actor limit, is present", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [actionsPolicy({ events: ["issues", "pull_request_target"] })],
  });

  const report = await onboard(repository, "check", fixture);

  assert.equal(policyRow(report)?.status, "present");
  assert.equal(policyRow(report)?.hint, undefined);
  assert.equal(reportPasses(report), true);
});

test("a public repository whose policy allows the operator and the App is present", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [
      actionsPolicy({
        events: ["issues", "pull_request_target"],
        actors: everyone,
      }),
    ],
  });

  assert.equal(
    policyRow(await onboard(repository, "check", fixture))?.status,
    "present",
  );
});

test("a public repository whose policy allows pull_request_target but not issues is blocked on issues", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [actionsPolicy({ events: ["pull_request_target"] })],
  });

  const row = policyRow(await onboard(repository, "check", fixture));

  assert.equal(row?.status, "blocked");
  assert.match(row?.detail ?? "", /does not allow the event issues\b/u);
});
