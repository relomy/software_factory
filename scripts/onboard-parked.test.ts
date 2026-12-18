// The onboarding command's `parked` label: fix mode creates or updates it from the table and then writes nothing,
// driven over the gh fake and the GitHub App fake.
import assert from "node:assert/strict";
import test from "node:test";
import { forgetCalls, repository, served, TABLE } from "./onboard-fixture.ts";
import { onboard } from "./onboard.ts";

const PARKED_DESCRIPTION =
  "Not now: stays open, and no one works on it until the owner asks";
const withoutParked = () => TABLE.filter(({ name }) => name !== "parked");
const labelWrites = (fixture: Awaited<ReturnType<typeof served>>) =>
  fixture.gh.calls.filter(({ args }) => args[0] === "label");

test("fix creates a missing parked label with the table's colour and description, and a second run writes nothing", async (t) => {
  const fixture = await served(t, { labels: withoutParked() });

  const first = await onboard(repository, "fix", fixture);

  const labels = first.pieces.find((entry) => entry.piece === "request-labels");
  assert.equal(labels?.status, "fixed");
  assert.equal(labels?.detail?.startsWith("created parked"), true);
  const writes = labelWrites(fixture);
  assert.deepEqual(
    writes.map(({ args }) => args),
    [
      [
        "label",
        "create",
        "parked",
        "--repo",
        repository,
        "--color",
        "bfd4f2",
        "--description",
        PARKED_DESCRIPTION,
      ],
    ],
  );
  assert.ok(fixture.app.tokens.includes(writes[0]?.env?.GH_TOKEN ?? ""));

  forgetCalls(fixture);
  const second = await onboard(repository, "fix", fixture);
  assert.equal(
    second.pieces.find((entry) => entry.piece === "request-labels")?.status,
    "present",
  );
  assert.deepEqual(labelWrites(fixture), []);
});

for (const color of ["bfd4f2", "BFD4F2", "#bfd4f2"]) {
  test(`fix writes nothing for a parked label whose colour is ${color}`, async (t) => {
    const fixture = await served(t, {
      labels: [
        ...withoutParked(),
        { name: "parked", color, description: PARKED_DESCRIPTION },
      ],
    });

    const report = await onboard(repository, "fix", fixture);

    assert.equal(
      report.pieces.find((entry) => entry.piece === "request-labels")?.status,
      "present",
    );
    assert.deepEqual(labelWrites(fixture), []);
  });
}

for (const [name, patch] of [
  ["another colour", { color: "000000" }],
  ["a missing description", { description: null }],
  ["another description", { description: "Parked" }],
] as const) {
  test(`fix updates a parked label with ${name}`, async (t) => {
    const fixture = await served(t, {
      labels: [
        ...withoutParked(),
        {
          name: "parked",
          color: "bfd4f2",
          description: PARKED_DESCRIPTION,
          ...patch,
        },
      ],
    });

    const report = await onboard(repository, "fix", fixture);

    const labels = report.pieces.find(
      (entry) => entry.piece === "request-labels",
    );
    assert.equal(labels?.status, "fixed");
    assert.equal(labels?.detail, "updated parked");
    assert.deepEqual(
      labelWrites(fixture).map(({ args }) => args.slice(0, 3)),
      [["label", "edit", "parked"]],
    );
  });
}
