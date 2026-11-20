import { readFile, stat } from "node:fs/promises";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";

// A phase that fails after the model ran must keep what the model left on the task branch, whatever the failure.
// Stands in for a model that committed `committed`: the head reads as moved once the model has run.
export async function committedModelHarness(runResult) {
  const committed = "9".repeat(40);
  const harness = await agentPhaseHarness(async (options) => {
    harness.modelHasRun = true;
    return runResult(options, committed);
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () =>
    harness.modelHasRun ? committed : startHead;
  // The engine's reference names the file by an absolute path; the relative path belongs to the state.
  const evidencePath =
    "/state/evidence/check-retention-test/implementation-attempt-001-x.json";
  harness.context.captureEvidence = async (item) => {
    harness.evidence.push(item);
    return {
      path: "evidence/check-retention-test/implementation-attempt-001-x.json",
      absolutePath: evidencePath,
    };
  };
  return Object.assign(harness, { committed, evidencePath });
}

// Runs a model phase whose first turn is `first()` and whose resumed turn, if one is asked for, is `resumed()`.
// Each returns the turn's stdout and commits; `moveHead` makes the task branch head the model's commit.
export async function continuationHarness({ first, resumed }) {
  const committed = "9".repeat(40);
  const calls = [];
  let moved = false;
  let numbered = 0;
  const turn = (partial) => ({
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    ...partial,
  });
  const harness = await agentPhaseHarness(async (options) => {
    calls.push({ kind: "run", options });
    const tempDirectory = options.agent.env.TMPDIR;
    calls.at(-1).tempDirectoryExists = await stat(tempDirectory).then(
      () => true,
      () => false
    );
    return {
      ...turn(first({ moveHead: () => (moved = true), committed })),
      resume: async (prompt, resumeOptions) => {
        calls.push({ kind: "resume", prompt, resumeOptions });
        calls.at(-1).tempDirectoryExists = await stat(tempDirectory).then(
          () => true,
          () => false
        );
        return turn(resumed({ moveHead: () => (moved = true), committed }));
      },
    };
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () => (moved ? committed : startHead);
  harness.context.captureEvidence = async (item) => {
    harness.evidence.push(item);
    numbered += 1;
    return {
      path: `evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
      absolutePath: `/state/evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
    };
  };
  const continuations = [];
  harness.context.recordContinuation = async (continuation) =>
    continuations.push(structuredClone(continuation));
  return Object.assign(harness, { committed, calls, continuations });
}

// Reviewers' real stdout for one turn each; see coordinator/fixtures/invalid-result.
export const fixture = (name) =>
  readFile(
    new URL(`./fixtures/invalid-result/${name}`, import.meta.url),
    "utf8"
  );

// A resumed turn that makes the commit an implementation phase needs, then reports `stdout`.
export const committingTurn =
  (stdout) =>
  ({ moveHead, committed }) => {
    moveHead();
    return { stdout, commits: [{ sha: committed }] };
  };

export const resumePrompts = (harness) =>
  harness.calls.filter((call) => call.kind === "resume");

export const IMPLEMENTED =
  '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>';
export const CONTINUATION_PROMPT =
  "You ended without a <factory-result>. Finish the task and emit exactly one <factory-result> block.";
export const BLOCK_PRESENT_PROMPT =
  /A <factory-result> block was present but could not be used/;

export const block = (json) => `<factory-result>${json}</factory-result>`;
// A fitting block, and the resumed turn that reports it, for each model phase.
export const RESUMED_FOR = {
  implementation: committingTurn(IMPLEMENTED),
  correction: committingTurn(IMPLEMENTED),
  review: () => ({ stdout: block('{"result":"reviewed","summary":"Spec"}') }),
};
