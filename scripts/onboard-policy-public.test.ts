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
  {
    name: "only a policy that evaluates",
    policies: [
      actionsPolicy({
        enforcement: "evaluate",
        events: ["issues", "pull_request_target"],
      }),
    ],
  },
  {
    name: "a policy that allows other events",
    policies: [
      actionsPolicy({
        id: 20713,
        include: ["~ALL"],
        exclude: [".github/workflows/factory-dispatch.yml"],
        events: ["issues", "pull_request_target"],
      }),
    ],
  },
]) {
  test(`check reports a public repository with ${name} as missing, with the reason and the Actions settings link, and zero writes`, async (t) => {
    const fixture = await served(t, { visibility: "public", policies });

    const report = await onboard(repository, "check", fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "missing");
    assert.match(row?.detail ?? "", /public/u);
    assert.match(row?.detail ?? "", /pull_request_target/u);
    assert.match(row?.hint ?? "", settings);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}

test("fix blocks a public repository with no allowing policy, as it blocks a missing installation, writing nothing for it", async (t) => {
  const fixture = await served(t, { visibility: "public" });

  const report = await onboard(repository, "fix", fixture);

  const row = policyRow(report);
  assert.equal(row?.status, "blocked");
  assert.match(row?.hint ?? "", settings);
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
      /does not allow the factory-fixture installation 4242/u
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
    "present"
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
