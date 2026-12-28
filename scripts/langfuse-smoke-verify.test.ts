import assert from "node:assert/strict";
import test from "node:test";
import {
  parseObservationsPage,
  verifySmokeTrace,
} from "./langfuse-smoke-verify.ts";

// An observation as the fixtures build it: every field the cases edit is present.
interface FixtureObservation {
  id: string;
  name: string;
  parentObservationId?: string;
  metadata: Record<string, string>;
}
type Change = (list: FixtureObservation[]) => FixtureObservation[];

const meta = (values: Record<string, string>) => values;
const observations = (): FixtureObservation[] => [
  { id: "run", name: "factory.run", metadata: meta({ outcome: "completed" }) },
  {
    id: "attempt",
    name: "factory.attempt",
    parentObservationId: "run",
    metadata: meta({ phase: "implementation", attempt_number: "1" }),
  },
  {
    id: "setup",
    name: "factory.setup",
    parentObservationId: "attempt",
    metadata: meta({ scope: "model", exit_code: "0" }),
  },
  {
    id: "check",
    name: "factory.check",
    parentObservationId: "attempt",
    metadata: meta({ scope: "head", outcome: "completed", exit_code: "0" }),
  },
  {
    id: "turn",
    name: "factory.turn",
    parentObservationId: "attempt",
    metadata: meta({ action_coverage: "available" }),
  },
  {
    id: "action",
    name: "factory.action",
    parentObservationId: "turn",
    metadata: meta({
      action: "acceptance-check",
      outcome: "completed",
      exit_code: "0",
      timing: "call-to-result",
    }),
  },
];

test("a complete synthetic Codex trace passes every check", () => {
  const result = verifySmokeTrace(observations());
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.checks.filter((check) => !check.ok),
    [],
  );
});

test("metadata under the Langfuse attribute prefix is read the same way", () => {
  const prefixed = observations();
  for (const observation of prefixed)
    observation.metadata = Object.fromEntries(
      Object.entries(observation.metadata).map(([key, value]) => [
        `langfuse.observation.metadata.${key}`,
        value,
      ]),
    );
  assert.equal(verifySmokeTrace(prefixed).ok, true);
});

for (const [name, change] of [
  ["a missing action", (list) => list.filter(({ id }) => id !== "action")],
  [
    "an action that is not the recognized check",
    (list) => {
      list.find(({ id }) => id === "action")!.metadata.action = "unknown";
      return list;
    },
  ],
  [
    "an action whose outcome is not completed",
    (list) => {
      list.find(({ id }) => id === "action")!.metadata.outcome = "failed";
      return list;
    },
  ],
  [
    "an action outside its turn",
    (list) => {
      list.find(({ id }) => id === "action")!.parentObservationId = "attempt";
      return list;
    },
  ],
  ["a missing head check", (list) => list.filter(({ id }) => id !== "check")],
  [
    "a check on another scope",
    (list) => {
      list.find(({ id }) => id === "check")!.metadata.scope = "baseline";
      return list;
    },
  ],
  ["a missing root", (list) => list.filter(({ id }) => id !== "run")],
] satisfies [string, Change][])
  test(`${name} fails the smoke`, () => {
    assert.equal(verifySmokeTrace(change(observations())).ok, false);
  });

test("no observations fail the smoke without throwing", () => {
  assert.equal(verifySmokeTrace([]).ok, false);
  assert.equal(verifySmokeTrace(undefined).ok, false);
});

// The body of `GET /api/public/v2/observations` (`ObservationsV2Response` of the Langfuse API reference,
// https://api.reference.langfuse.com): `parentObservationId`, `name` and `metadata` are nullable.
test("a read page keeps the fields the checks use, a null parent included, and the cursor", () => {
  const page = parseObservationsPage({
    data: [
      {
        id: "run",
        name: "factory.run",
        parentObservationId: null,
        metadata: { outcome: "completed" },
        traceId: "unread",
      },
    ],
    meta: { cursor: "next" },
  });
  assert.deepEqual(page, {
    data: [
      {
        id: "run",
        name: "factory.run",
        parentObservationId: null,
        metadata: { outcome: "completed" },
      },
    ],
    cursor: "next",
  });
});

test("a read page that is not the documented shape yields no observations", () => {
  for (const body of [null, undefined, "text", 7, [], {}, { data: "x" }])
    assert.deepEqual(parseObservationsPage(body), {
      data: undefined,
      cursor: undefined,
    });
  // Each element stays counted; one that is not an object, and metadata that is not one, carry nothing.
  assert.deepEqual(
    parseObservationsPage({
      data: [null, "text", { name: "factory.turn", metadata: null }],
      meta: "x",
    }),
    {
      data: [
        null,
        null,
        {
          id: undefined,
          name: "factory.turn",
          parentObservationId: undefined,
          metadata: undefined,
        },
      ],
      cursor: undefined,
    },
  );
});
