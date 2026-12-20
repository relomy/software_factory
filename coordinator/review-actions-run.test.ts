// The Review's run-started lifecycle event names the receiver's GitHub Actions run, so a dashboard can find the live
// diagnostics folder. Only the receiver passes it; a local Review starts without it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  factoryJson,
  recordingRunners,
  reviewPrEnvironment,
  runCli,
} from "./cli-config-fixtures.ts";

async function startedEvent(extra: string[]) {
  let started: Record<string, unknown> | undefined;
  await reviewPrEnvironment(
    async ({ args, createWriters, stateDir }) => {
      const runners = recordingRunners({
        checks: () => ({ result: "failed", findings: ["red"] }),
      });
      await runCli([...args, ...extra], {
        createWriters,
        createPhaseRunner: runners.createPhaseRunner,
      });
      const lines = (
        await readFile(
          join(
            stateDir,
            "diagnostics",
            "review-7",
            "coordinator-lifecycle.jsonl",
          ),
          "utf8",
        )
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      started = lines.find(({ event }) => event === "run-started");
    },
    { baseConfig: factoryJson({ checks: ["base-check"] }) },
  );
  return started!;
}

test("a forwarded Review records the Actions run id and attempt when it starts", async () => {
  const started = await startedEvent([
    "--actions-run-id",
    "1234567890",
    "--actions-run-attempt",
    "1",
  ]);
  assert.deepEqual(started.actionsRun, { id: 1234567890, attempt: 1 });
});

test("a retry keeps the run id and records its own attempt", async () => {
  const started = await startedEvent([
    "--actions-run-id",
    "1234567890",
    "--actions-run-attempt",
    "2",
  ]);
  assert.deepEqual(started.actionsRun, { id: 1234567890, attempt: 2 });
});

test("a local Review records no Actions run", async () => {
  assert.equal(Object.hasOwn(await startedEvent([]), "actionsRun"), false);
});

for (const [id, attempt] of [
  ["1234567890", "0"],
  ["0", "1"],
  ["12abc", "1"],
  ["-5", "1"],
  ["1.5", "1"],
  ["9007199254740993", "1"],
  ["1234567890", "x"],
]) {
  test(`Actions run id ${id} with attempt ${attempt} is omitted`, async () => {
    const started = await startedEvent([
      "--actions-run-id",
      id!,
      "--actions-run-attempt",
      attempt!,
    ]);
    assert.equal(Object.hasOwn(started, "actionsRun"), false);
  });
}

test("one value alone is omitted", async () => {
  const started = await startedEvent(["--actions-run-id", "1234567890"]);
  assert.equal(Object.hasOwn(started, "actionsRun"), false);
});
