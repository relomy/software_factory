// Fix mode creates the Actions policy through the operator's gh, only when a public repository has no policy meant
// for the forwarder; every other case is blocked with no write. Driven over the gh fake: no live calls.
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
const posts = (fixture: Awaited<ReturnType<typeof served>>) =>
  fixture.gh.calls.filter(({ args }) => args.includes("POST"));
const events = ["issues", "pull_request_target"];
const NAME = "factory-dispatch: allow pull_request_target";
const PATH = ".github/workflows/factory-dispatch.yml";

for (const [name, policies] of [
  ["no policy", []],
  [
    "only policies for other workflows",
    [actionsPolicy({ include: [".github/workflows/ci.yml"], events: [] })],
  ],
] as const)
  test(`fix creates the policy for a public repository with ${name}, once`, async (t) => {
    const fixture = await served(t, {
      visibility: "public",
      policies: [...policies],
    });

    const report = await onboard(repository, "fix", fixture);

    assert.equal(policyRow(report)?.status, "fixed");
    assert.equal(reportPasses(report), true);
    const [post, ...rest] = posts(fixture);
    assert.equal(rest.length, 0);
    assert.deepEqual(post?.args, [
      "api",
      "--method",
      "POST",
      `repos/${repository}/actions/policies`,
      "--input",
      "-",
    ]);
    assert.equal(post?.env, undefined, "the operator's gh, not the App token");
    assert.deepEqual(JSON.parse(post?.input ?? ""), {
      name: NAME,
      target: "actions",
      enforcement: "active",
      conditions: { workflow_path: { include: [PATH], exclude: [] } },
      rules: [
        {
          type: "restrict_action_events",
          parameters: { allowed_events: events },
        },
      ],
    });

    const again = await onboard(repository, "fix", fixture);
    assert.equal(policyRow(again)?.status, "present");
    assert.equal(posts(fixture).length, 1, "no second POST");
  });

const operatorOnly = [{ id: OPERATOR.id, type: "User" }];
const app = [{ id: INSTALLATION_ID, type: "IntegrationInstallation" }];
for (const [name, policy] of [
  ["missing an event", actionsPolicy({ events: ["pull_request_target"] })],
  ["disabled", actionsPolicy({ enforcement: "disabled", events })],
  ["evaluating", actionsPolicy({ enforcement: "evaluate", events })],
  [
    "with the broad path ~ALL",
    actionsPolicy({ include: ["~ALL"], events: ["pull_request"] }),
  ],
  [
    "with the forwarder and another path",
    actionsPolicy({ include: [PATH, ".github/workflows/ci.yml"], events: [] }),
  ],
  [
    "actor-limited without the App",
    actionsPolicy({ events, actors: operatorOnly }),
  ],
  [
    "actor-limited without the operator",
    actionsPolicy({ events, actors: app }),
  ],
] as const)
  test(`fix blocks a public repository's policy ${name} with no write, and the hint has the command`, async (t) => {
    const fixture = await served(t, {
      visibility: "public",
      policies: [policy],
    });

    const report = await onboard(repository, "fix", fixture);

    const row = policyRow(report);
    assert.equal(row?.status, "blocked");
    assert.equal(reportPasses(report), false);
    assertNoWrites({ ...fixture, gh: fixture.gh });
    const hint = row?.hint ?? "";
    assert.ok(hint.includes(NAME));
    assert.ok(hint.includes(PATH));
    assert.ok(hint.includes("issues and pull_request_target"));
    const command = /echo '(.*)' \| gh (api .*)$/u.exec(hint);
    assert.equal(
      command?.[2],
      `api --method POST repos/${repository}/actions/policies --input -`,
    );
    assert.deepEqual(JSON.parse(command?.[1] ?? ""), {
      name: NAME,
      target: "actions",
      enforcement: "active",
      conditions: { workflow_path: { include: [PATH], exclude: [] } },
      rules: [
        {
          type: "restrict_action_events",
          parameters: { allowed_events: events },
        },
      ],
    });
  });

test("fix does nothing for a private repository", async (t) => {
  const fixture = await served(t, { visibility: "private", policies: [] });

  const report = await onboard(repository, "fix", fixture);

  assert.equal(policyRow(report)?.status, "present");
  assert.equal(posts(fixture).length, 0);
});

test("check never writes, with no policy", async (t) => {
  const fixture = await served(t, { visibility: "public", policies: [] });

  const report = await onboard(repository, "check", fixture);

  assert.equal(policyRow(report)?.status, "missing");
  assertNoWrites(fixture);
});

test("fix writes no policy when the assessment stopped", async (t) => {
  const fixture = await served(t, { visibility: "public", config: undefined });

  const report = await onboard(repository, "fix", fixture);

  assert.equal(report.stopped, true);
  assert.equal(posts(fixture).length, 0);
});

test("a failing POST blocks the row with GitHub's message, a non-zero result and no token", async (t) => {
  const fixture = await served(t, {
    visibility: "public",
    policies: [],
    fail: ["--method POST"],
  });

  const report = await onboard(repository, "fix", fixture);

  const row = policyRow(report);
  assert.equal(row?.status, "blocked");
  assert.match(row?.detail ?? "", /Resource not accessible/u);
  assert.equal(reportPasses(report), false);
  assert.doesNotMatch(JSON.stringify(report), /github_pat_|ghs_/u);
});
