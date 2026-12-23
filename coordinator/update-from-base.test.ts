// The update from the base after GitHub refuses a push for a workflow file the run did not change.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BaseUpdate } from "./run-flow-types.ts";
import { parseSavedRun } from "./saved-run-validation.ts";
import { publishWithBaseUpdate } from "./update-from-base.ts";
import { WorkflowPushRefused } from "./workflow-files-need-human.ts";

const HEAD = "a".repeat(40);
const MERGED = "b".repeat(40);
const TIP = "c".repeat(40);

type Update = BaseUpdate;

async function scenario(
  update: Update,
  {
    checks = "passed",
    checksThrow = false,
    refusedBefore = false,
    pushes = [] as Array<"refuse" | "accept">,
  }: {
    checks?: "passed" | "failed";
    checksThrow?: boolean;
    refusedBefore?: boolean;
    pushes?: Array<"refuse" | "accept">;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "factory-base-update-"));
  try {
    const statePath = join(directory, "run.json");
    const state = parseSavedRun(
      {
        taskId: "t",
        status: "running",
        currentHead: HEAD,
        startingCommit: "d".repeat(40),
        correctionCycles: 0,
        history: [],
        checkAttempts: [],
        events: [],
        reviewedHeads: [],
        runRepository: {
          repositoryPath: directory,
          currentHead: HEAD,
          status: "initialized",
        },
        ...(refusedBefore
          ? { pushRefusal: { commit: HEAD, at: "2026-01-01T00:00:00.000Z" } }
          : {}),
      },
      { taskId: "t", origin: "new" },
    );
    const calls: string[] = [];
    const answers = [...pushes];
    let error: unknown;
    const ended = await publishWithBaseUpdate({
      state,
      statePath,
      phase: (async (name: string, context: { head: string }) => {
        // The phase checks the run's head: the merge commit has to be it when they run.
        calls.push(`${name}:${context.head}@${state.currentHead}`);
        if (checksThrow) throw new Error("sandbox lost");
        return checks === "passed"
          ? { result: "passed" }
          : { result: "failed", findings: ["lint failed"] };
      }) as never,
      publication: {
        base: "main",
        git: {
          updateFromBase: async (request: { recovery?: boolean }) => {
            calls.push(`update:${request.recovery ?? false}`);
            return update;
          },
          moveHead: async (request: { from: string; to: string }) => {
            calls.push(`move:${request.from}>${request.to}`);
          },
        },
      },
      publish: async () => {
        calls.push(`push:${state.currentHead}`);
        if (answers.shift() === "refuse")
          throw new WorkflowPushRefused("refused");
      },
    }).catch((thrown: unknown) => {
      if (!checksThrow) throw thrown;
      error = thrown;
      return undefined;
    });
    return { ended, state, calls, error };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a refused push merges the base, checks the merge and publishes it", async () => {
  const { ended, state, calls } = await scenario(
    { result: "merged", commit: MERGED, baseTip: TIP },
    { pushes: ["refuse", "accept"] },
  );
  assert.equal(ended, undefined);
  assert.deepEqual(calls, [
    `push:${HEAD}`,
    "update:false",
    `move:${HEAD}>${MERGED}`,
    `checks:${MERGED}@${MERGED}`,
    `push:${MERGED}`,
  ]);
  assert.equal(state.currentHead, MERGED);
  assert.equal(state.baseUpdate?.baseTip, TIP);
  assert.equal(state.pushRefusal?.commit, HEAD);
});

test("a run that already failed this way updates without pushing the refused commit again", async () => {
  const { calls } = await scenario(
    { result: "merged", commit: MERGED, baseTip: TIP },
    { refusedBefore: true, pushes: ["accept"] },
  );
  assert.deepEqual(calls, [
    "update:true",
    `move:${HEAD}>${MERGED}`,
    `checks:${MERGED}@${MERGED}`,
    `push:${MERGED}`,
  ]);
});

test("a conflict ends the run naming the files and keeps the finished commit", async () => {
  const { ended, state, calls } = await scenario(
    { result: "conflict", baseTip: TIP, files: ["a.txt", "b.txt"] },
    { pushes: ["refuse"] },
  );
  assert.equal(state.status, "failed");
  assert.equal(state.failedStage, "update-from-base-conflict");
  assert.match(String(state.error ?? ""), /conflicts in a\.txt, b\.txt/u);
  assert.equal(state.currentHead, HEAD);
  assert.equal(state.publicationNeedsAttention, true);
  assert.ok(ended);
  assert.deepEqual(calls, [`push:${HEAD}`, "update:false"]);
});

test("failed checks on the merge end the run, keep the finished commit and push nothing more", async () => {
  const { ended, state, calls } = await scenario(
    { result: "merged", commit: MERGED, baseTip: TIP },
    { checks: "failed", pushes: ["refuse"] },
  );
  assert.equal(state.status, "checks-failed");
  assert.equal(state.failedStage, "update-from-base-checks");
  assert.equal(state.currentHead, HEAD);
  assert.equal(state.baseUpdate, undefined);
  assert.ok(ended);
  assert.deepEqual(calls, [
    `push:${HEAD}`,
    "update:false",
    `move:${HEAD}>${MERGED}`,
    `checks:${MERGED}@${MERGED}`,
    `move:${MERGED}>${HEAD}`,
  ]);
});

test("checks that cannot run on the merge put the finished commit back before the error ends the run", async () => {
  const { state, calls, error } = await scenario(
    { result: "merged", commit: MERGED, baseTip: TIP },
    { checksThrow: true, pushes: ["refuse"] },
  );
  assert.match(String((error as Error).message), /sandbox lost/u);
  assert.equal(state.currentHead, HEAD);
  assert.equal(state.baseUpdate, undefined);
  assert.deepEqual(calls, [
    `push:${HEAD}`,
    "update:false",
    `move:${HEAD}>${MERGED}`,
    `checks:${MERGED}@${MERGED}`,
    `move:${MERGED}>${HEAD}`,
  ]);
});

test("a refusal with nothing to merge is a failure, and any other push failure passes through", async () => {
  await assert.rejects(
    scenario({ result: "up-to-date", baseTip: TIP }, { pushes: ["refuse"] }),
    WorkflowPushRefused,
  );
  await assert.rejects(
    scenario(
      { result: "merged", commit: MERGED, baseTip: TIP },
      { pushes: ["refuse", "refuse"] },
    ),
    WorkflowPushRefused,
  );
});

test("a recovery whose publisher cannot update from the base says so, not a TypeError", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-base-update-"));
  try {
    const state = parseSavedRun(
      {
        taskId: "t",
        status: "running",
        currentHead: HEAD,
        startingCommit: "d".repeat(40),
        correctionCycles: 0,
        history: [],
        checkAttempts: [],
        events: [],
        reviewedHeads: [],
        runRepository: {
          repositoryPath: directory,
          currentHead: HEAD,
          status: "initialized",
        },
        pushRefusal: { commit: HEAD, at: "2026-01-01T00:00:00.000Z" },
      },
      { taskId: "t", origin: "new" },
    );
    await assert.rejects(
      publishWithBaseUpdate({
        state,
        statePath: join(directory, "run.json"),
        phase: () => {
          throw new Error("no checks expected");
        },
        publication: { base: "main", git: {} },
        publish: async () => {
          throw new Error("no push expected");
        },
      }),
      (error: Error) =>
        !(error instanceof TypeError) &&
        /cannot update a run from the base/u.test(error.message),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
