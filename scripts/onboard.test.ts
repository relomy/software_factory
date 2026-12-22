// The onboarding command's read-only `--check` report, driven over the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoWrites,
  repository,
  served,
  drifted,
  TEMPLATE,
} from "./onboard-fixture.ts";
import { onboard, reportPasses } from "./onboard.ts";

test("check reports every piece of an onboarded repository present, with zero writes", async (t) => {
  const fixture = await served(t);

  const report = await onboard(repository, "check", fixture);

  assert.deepEqual(
    report.pieces.map(({ piece, status }) => ({ piece, status })),
    [
      { piece: "app-installation", status: "present" },
      { piece: "factory-config", status: "present" },
      { piece: "request-labels", status: "present" },
      { piece: "dispatch-secret", status: "present" },
      { piece: "forwarder-workflow", status: "present" },
      { piece: "actions-policy", status: "present" },
    ],
  );
  assert.equal(report.stopped, false);
  assert.deepEqual(fixture.app.violations, []);
  assertNoWrites(fixture);
});

test("check stops at a missing App installation and gives the App's install-settings URL", async (t) => {
  const fixture = await served(t, { app: { installedOn: ["relomy/other"] } });

  const report = await onboard(repository, "check", fixture);

  assert.equal(report.stopped, true);
  assert.equal(report.pieces.length, 1);
  const [installation] = report.pieces;
  assert.equal(installation?.piece, "app-installation");
  assert.equal(installation?.status, "missing");
  assert.match(
    installation?.hint ?? "",
    /https:\/\/github\.com\/apps\/factory-fixture\/installations\/new/u,
  );
  assert.ok(
    !fixture.gh.calls.some(({ args }) => args.join(" ").includes(repository)),
    "no read of the repository after the precondition failed",
  );
  assertNoWrites(fixture);
});

test("check reports a failing installation lookup as blocked and stops", async (t) => {
  const fixture = await served(t, {
    app: { installedOn: [repository], installationStatus: 500 },
  });

  const report = await onboard(repository, "check", fixture);

  assert.equal(report.stopped, true);
  assert.deepEqual(
    report.pieces.map(({ piece, status }) => ({ piece, status })),
    [{ piece: "app-installation", status: "blocked" }],
  );
  assert.match(report.pieces[0]?.detail ?? "", /HTTP status 500/u);
});

for (const { name, config, problem } of [
  { name: "missing", config: undefined, problem: /file is missing/u },
  {
    name: "invalid",
    config: JSON.stringify({ setup: ["npm ci"] }),
    problem: /"checks" must be a non-empty array/u,
  },
]) {
  test(`check stops at a ${name} .factory.json with the problem and a pointer to the target-repos doc`, async (t) => {
    const fixture = await served(t, { config });

    const report = await onboard(repository, "check", fixture);

    assert.equal(report.stopped, true);
    assert.deepEqual(
      report.pieces.map(({ piece, status }) => ({ piece, status })),
      [
        { piece: "app-installation", status: "present" },
        { piece: "factory-config", status: "missing" },
      ],
    );
    const [, config_] = report.pieces;
    assert.match(config_?.detail ?? "", /\.factory\.json at c0ffee1/u);
    assert.match(config_?.detail ?? "", problem);
    assert.match(config_?.hint ?? "", /docs\/coordinator\/target-repos\.md/u);
    assert.ok(
      !fixture.gh.calls.some(({ args }) =>
        /\/labels|\/actions\//u.test(args.join(" ")),
      ),
      "nothing else is read after the precondition failed",
    );
    assertNoWrites(fixture);
  });
}

test("check reports each drifted label colour or description by name, without writing", async (t) => {
  const fixture = await served(t, {
    labels: drifted({
      "agent:explore": { color: "#8250DF", description: "old" },
      "needs-triage": { color: "000000" },
      "agent:review": { color: "1D76DB" },
    }),
  });

  const report = await onboard(repository, "check", fixture);

  const labels = report.pieces.find(({ piece }) => piece === "request-labels");
  assert.equal(labels?.status, "missing");
  assert.equal(
    labels?.detail,
    "drifted agent:explore (description), needs-triage (colour)",
    "colour compares case-insensitively and without a leading #",
  );
  assert.equal(reportPasses(report), false);
  assertNoWrites(fixture);
});

test("check reports a label whose description GitHub answers as null as drifted", async (t) => {
  const fixture = await served(t, {
    labels: drifted({ "needs-info": { description: null } }),
  });

  const { pieces } = await onboard(repository, "check", fixture);

  const labels = pieces.find(({ piece }) => piece === "request-labels");
  assert.equal(labels?.status, "missing");
  assert.equal(labels?.detail, "drifted needs-info (description)");
});

test("check reports missing request labels and a missing dispatch secret with fix hints", async (t) => {
  const fixture = await served(t, {
    labels: ["bug", "agent:implement", "agent:review"],
    secrets: ["OTHER_SECRET"],
  });

  const { pieces, stopped } = await onboard(repository, "check", fixture);

  const [labels, secret] = pieces.slice(2);
  assert.equal(stopped, false);
  assert.equal(labels?.status, "missing");
  assert.match(
    labels?.detail ?? "",
    /missing agent:explore, agent:update-branch, agent:in-progress, agent:needs-attention, needs-triage, needs-info, ready-for-agent, needs-decision, parked/u,
  );
  assert.match(labels?.hint ?? "", /npm run onboard -- relomy\/served/u);
  assert.equal(secret?.status, "missing");
  assert.match(
    secret?.hint ?? "",
    /gh secret set FACTORY_DISPATCH_TOKEN --repo relomy\/served/u,
  );
  assertNoWrites(fixture);
});

for (const { name, forwarder, detail } of [
  { name: "a missing", forwarder: undefined, detail: /does not exist/u },
  {
    // The pre-switch forwarder: `pull_request`, which GitHub does not run on a conflicted pull request.
    name: "a stale",
    forwarder: TEMPLATE.replace(
      "  pull_request_target:\n",
      "  pull_request:\n",
    ),
    detail: /differs from the template/u,
  },
  {
    // The forwarder from before the receiver moved to factory_ops.
    name: "a software_factory-dispatching",
    forwarder: TEMPLATE.replace(
      "repos/relomy/factory_ops/",
      "repos/relomy/software_factory/",
    ),
    detail: /differs from the template/u,
  },
]) {
  test(`check reports ${name} forwarder workflow with a fix hint, with zero writes`, async (t) => {
    const fixture = await served(t, { forwarder });

    const report = await onboard(repository, "check", fixture);

    const piece = report.pieces.find(
      ({ piece: name_ }) => name_ === "forwarder-workflow",
    );
    assert.equal(piece?.status, "missing");
    assert.match(
      piece?.detail ?? "",
      /\.github\/workflows\/factory-dispatch\.yml/u,
    );
    assert.match(piece?.detail ?? "", detail);
    assert.match(piece?.hint ?? "", /npm run onboard -- relomy\/served/u);
    assert.equal(reportPasses(report), false);
    assertNoWrites(fixture);
  });
}

test("check reports an open onboarding pull request instead of the forwarder fix, with zero writes", async (t) => {
  const fixture = await served(t, {
    forwarder: undefined,
    branches: { "factory/onboard-forwarder": TEMPLATE },
    pulls: ["factory/onboard-forwarder"],
  });

  const report = await onboard(repository, "check", fixture);

  const piece = report.pieces.find(
    ({ piece: name }) => name === "forwarder-workflow",
  );
  assert.equal(piece?.status, "missing");
  assert.match(piece?.detail ?? "", /onboarding pull request #10 is open/u);
  assert.match(
    piece?.hint ?? "",
    /merge https:\/\/github\.com\/relomy\/served\/pull\/10/u,
  );
  assertNoWrites(fixture);
});

test("check reports a failing read as blocked on its piece and stops, with zero writes", async (t) => {
  const fixture = await served(t, { fail: ["/labels"] });

  const report = await onboard(repository, "check", fixture);

  assert.equal(report.stopped, true);
  assert.deepEqual(
    report.pieces.map(({ piece, status }) => ({ piece, status })),
    [
      { piece: "app-installation", status: "present" },
      { piece: "factory-config", status: "present" },
      { piece: "request-labels", status: "blocked" },
    ],
  );
  assert.match(report.pieces[2]?.detail ?? "", /HTTP 502/u);
  assert.match(report.pieces[2]?.hint ?? "", /run the command again/u);
  assertNoWrites(fixture);
});

test("check reports an empty repository's .factory.json missing and stops", async (t) => {
  const fixture = await served(t, { empty: true });

  const report = await onboard(repository, "check", fixture);

  assert.equal(report.stopped, true);
  assert.equal(report.pieces[1]?.piece, "factory-config");
  assert.equal(report.pieces[1]?.status, "missing");
  assert.match(report.pieces[1]?.detail ?? "", /empty/u);
  assert.match(report.pieces[1]?.hint ?? "", /target-repos\.md/u);
});
