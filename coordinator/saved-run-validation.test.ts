// The saved-run file is checked where it is loaded: a record that does not match the shape the engine reads is
// refused before anything is changed, and every record the coordinator writes still loads.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { runTask } from "./engine.ts";
import {
  task,
  coordinatorIdentity,
  implemented,
  abortedAtFailingChecks,
} from "./engine-fixtures.ts";

type Record_ = Record<string, unknown>;
type SavedFile = Record_ & { history: Record_[] };

// A saved checks-failed run, the record `--resume-checks` and the publication recovery load.
async function savedRun(stateDirectory: string) {
  const aborted = abortedAtFailingChecks();
  await runTask(
    task,
    {
      async run(phase: string, context: { baseline?: boolean }) {
        if (context.baseline) return { result: "passed" };
        if (phase === "implementation") return implemented("3".repeat(40));
        const checks = aborted.failingChecks({
          result: "failed",
          findings: ["check failed"],
        }) as { result: string };
        return checks;
      },
    },
    stateDirectory,
    { coordinatorIdentity, signal: aborted.signal },
  );
  const path = join(stateDirectory, `${task.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as SavedFile;
  return { path, record };
}

const refusal = (problem: string) =>
  new RegExp(
    `^Error: Saved run for task ${task.id} is not a valid run record: ${problem.replace(/[[\]().]/g, "\\$&")}; inspect the saved run, which is left untouched$`,
  );

// Each case: the damage (a patch merged over the saved record; `undefined` removes a field) and the problem the
// refusal names.
const H = "a".repeat(40);
const done = { phase: "checks", status: "completed", attempt: 1 };
const attempt = { attempt: 1, head: H, result: "failed" };
const repository = {
  repositoryPath: "/r",
  status: "initialized",
  currentHead: H,
};
const damages: [Record_, string][] = [
  [{ taskId: undefined }, "taskId must be a string"],
  [{ taskId: 7 }, "taskId must be a string"],
  [{ status: undefined }, "status must be a string"],
  [{ status: ["failed"] }, "status must be a string"],
  [{ currentPhase: 4 }, "currentPhase must be a string"],
  [{ currentHead: undefined }, "currentHead must be a string"],
  [{ currentHead: 12 }, "currentHead must be a string"],
  [{ startingCommit: undefined }, "startingCommit must be a string"],
  [{ startingCommit: null }, "startingCommit must be a string"],
  [
    { correctionCycles: undefined },
    "correctionCycles must be a non-negative integer",
  ],
  [
    { correctionCycles: "0" },
    "correctionCycles must be a non-negative integer",
  ],
  [{ correctionCycles: -1 }, "correctionCycles must be a non-negative integer"],
  [{ history: undefined }, "history must be an array"],
  [{ history: {} }, "history must be an array"],
  [{ history: [null] }, "history[0] must be an object"],
  [{ history: [{ ...done, phase: 1 }] }, "history[0].phase must be a string"],
  [
    { history: [{ ...done, status: undefined }] },
    "history[0].status must be a string",
  ],
  [
    { history: [{ ...done, attempt: "1" }] },
    "history[0].attempt must be a non-negative integer",
  ],
  [
    { history: [{ ...done, result: "failed" }] },
    "history[0].result must be an object",
  ],
  [
    { history: [{ ...done, result: {} }] },
    "history[0].result.result must be a string",
  ],
  [
    { history: [{ ...done, evidence: "x" }] },
    "history[0].evidence must be an array",
  ],
  [{ checkAttempts: undefined }, "checkAttempts must be an array"],
  [{ checkAttempts: "none" }, "checkAttempts must be an array"],
  [{ checkAttempts: [1] }, "checkAttempts[0] must be an object"],
  [
    { checkAttempts: [{ ...attempt, attempt: undefined }] },
    "checkAttempts[0].attempt must be a non-negative integer",
  ],
  [
    { checkAttempts: [{ ...attempt, head: 3 }] },
    "checkAttempts[0].head must be a string",
  ],
  [
    { checkAttempts: [{ ...attempt, result: false }] },
    "checkAttempts[0].result must be a string",
  ],
  [
    { checkAttempts: [{ ...attempt, attribution: "x" }] },
    "checkAttempts[0].attribution must be an array",
  ],
  [
    { checkAttempts: [{ ...attempt, attribution: [{ check: "lint" }] }] },
    "checkAttempts[0].attribution[0].attribution must be a string",
  ],
  [{ events: undefined }, "events must be an array"],
  [{ events: "none" }, "events must be an array"],
  [{ events: ["resume"] }, "events[0] must be an object"],
  [{ events: [{ at: "now" }] }, "events[0].type must be a string"],
  [{ reviewedHeads: undefined }, "reviewedHeads must be an array"],
  [{ reviewedHeads: {} }, "reviewedHeads must be an array"],
  [{ reviewedHeads: [{ head: 4 }] }, "reviewedHeads[0].head must be a string"],
  [
    { reviewedHeads: [{ head: H, resultHead: 4 }] },
    "reviewedHeads[0].resultHead must be a string",
  ],
  [{ publication: "pushed" }, "publication must be an object"],
  [{ publication: { branch: 1 } }, "publication.branch must be a string"],
  [{ publication: { commit: 1 } }, "publication.commit must be a string"],
  [{ runRepository: "/r" }, "runRepository must be an object"],
  [
    { runRepository: { ...repository, repositoryPath: undefined } },
    "runRepository.repositoryPath must be a string",
  ],
  [
    { runRepository: { ...repository, status: 1 } },
    "runRepository.status must be a string",
  ],
  [
    { runRepository: { ...repository, currentHead: undefined } },
    "runRepository.currentHead must be a string",
  ],
  [{ hookBypass: "none" }, "hookBypass must be an object"],
  [
    { hookBypass: { detected: "yes" } },
    "hookBypass.detected must be a boolean",
  ],
  [{ unchangedCorrection: "none" }, "unchangedCorrection must be an object"],
  [
    { unchangedCorrection: { head: 1 } },
    "unchangedCorrection.head must be a string",
  ],
  // The coordinator's own line at the top of the review comment.
  [{ unmetVisualEvidenceNote: 1 }, "unmetVisualEvidenceNote must be a string"],
];

for (const [damage, problem] of damages) {
  test(`a saved run damaged as ${inspect(damage, { breakLength: Infinity, depth: 4 })} is refused at load, untouched`, async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "factory-saved-run-"));
    try {
      const { path, record } = await savedRun(stateDirectory);
      const damaged = JSON.stringify({ ...record, ...damage });
      await writeFile(path, damaged);
      let calls = 0;
      const phaseRunner = {
        async run() {
          calls += 1;
          return { result: "passed" };
        },
      };
      await assert.rejects(
        runTask(task, phaseRunner, stateDirectory, {
          resumeChecks: true,
          coordinatorIdentity,
        }),
        refusal(problem),
      );
      await assert.rejects(
        runTask(task, phaseRunner, stateDirectory, {
          resumePublication: true,
          publication: { base: "main", git: {} },
          coordinatorIdentity,
        }),
        refusal(problem),
      );
      assert.equal(calls, 0);
      assert.equal(await readFile(path, "utf8"), damaged);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
}

for (const content of ["null", "[]", '"run"', "7"]) {
  test(`a saved run file holding ${content} is refused at load`, async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "factory-saved-run-"));
    try {
      const { path } = await savedRun(stateDirectory);
      await writeFile(path, content);
      await assert.rejects(
        runTask(
          task,
          {
            async run() {
              return { result: "passed" };
            },
          },
          stateDirectory,
          { resumeChecks: true, coordinatorIdentity },
        ),
        refusal("the record must be an object"),
      );
      assert.equal(await readFile(path, "utf8"), content);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
}

test("a validated saved run keeps the fields the engine does not read", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-saved-run-"));
  try {
    const { path, record } = await savedRun(stateDirectory);
    record.futureField = { nested: ["kept"] };
    record.history = record.history.map((entry) => ({
      ...entry,
      futureEntryField: 1,
    }));
    await writeFile(path, JSON.stringify(record));
    await runTask(
      task,
      {
        async run(phase: string, context: { currentHead: string }) {
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      { resumeChecks: true, coordinatorIdentity },
    );
    const saved = JSON.parse(await readFile(path, "utf8")) as SavedFile;
    assert.deepEqual(saved.futureField, { nested: ["kept"] });
    assert.equal(saved.status, "human-review");
    assert.equal(saved.history[0]?.futureEntryField, 1);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
