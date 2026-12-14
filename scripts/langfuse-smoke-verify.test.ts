import assert from "node:assert/strict";
import test from "node:test";
import { verifySmokeTrace } from "./langfuse-smoke-verify.ts";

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
