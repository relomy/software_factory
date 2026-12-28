import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import {
  agentPhaseHarness,
  isStandardsEvidence,
} from "./agent-phase-harness.ts";
import type { Provider } from "./agent-phase-harness.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

type Harness = Awaited<ReturnType<typeof agentPhaseHarness>>;
type RunOptions = Parameters<ModelTurn>[0];
// What a scripted turn reports (`stdout`, `commits`); the fixture fills in the rest.
type TurnParts = Record<string, unknown>;
interface TurnHelpers {
  moveHead: () => void;
  committed: string;
}
// One model call the continuation harness saw: the first run or the resume.
interface Call {
  kind: string;
  options?: RunOptions;
  prompt?: string;
  resumeOptions?: unknown;
  tempDirectoryExists?: boolean;
}

// A phase that fails after the model ran must keep what the model left on the task branch, whatever the failure.
// Stands in for a model that committed `committed`: the head reads as moved once the model has run.
export async function committedModelHarness(
  runResult: (options: RunOptions, committed: string) => unknown,
  extra: Parameters<typeof agentPhaseHarness>[1] = {},
) {
  const committed = "9".repeat(40);
  const harness: Harness & { modelHasRun?: boolean } = await agentPhaseHarness(
    async (options) => {
      harness.modelHasRun = true;
      harness.sandbox.head = committed;
      return runResult(options, committed);
    },
    extra,
  );
  // The engine's reference names the file by an absolute path; the relative path belongs to the state.
  const evidencePath =
    "/state/evidence/check-retention-test/implementation-attempt-001-x.json";
  harness.context.captureEvidence = async (item) => {
    (isStandardsEvidence(item)
      ? harness.standardsEvidence
      : harness.evidence
    ).push(item);
    return {
      path: "evidence/check-retention-test/implementation-attempt-001-x.json",
      absolutePath: evidencePath,
    };
  };
  return Object.assign(harness, { committed, evidencePath });
}

// Runs a model phase whose first turn is `first()` and whose resumed turn, if one is asked for, is `resumed()`.
// Each returns the turn's stdout and commits; `moveHead` makes the task branch head the model's commit.
// A `corrected` turn is what the resumed turn's own resume returns: the correction turn, a third model turn.
export async function continuationHarness({
  first,
  resumed,
  corrected,
  provider,
}: {
  provider?: Provider;
  first: (helpers: TurnHelpers) => TurnParts;
  resumed: (helpers: TurnHelpers) => TurnParts;
  corrected?: (helpers: TurnHelpers) => TurnParts;
}) {
  const committed = "9".repeat(40);
  const calls: Call[] = [];
  let numbered = 0;
  const turn = (partial: TurnParts) => ({
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    ...partial,
  });
  const harness = await agentPhaseHarness(
    async (options) => {
      calls.push({ kind: "run", options });
      const tempDirectory = options.agent.env!.TMPDIR!;
      calls.at(-1)!.tempDirectoryExists = await stat(tempDirectory).then(
        () => true,
        () => false,
      );
      return {
        ...turn(first({ moveHead, committed })),
        resume: async (prompt: string, resumeOptions: unknown) => {
          calls.push({ kind: "resume", prompt, resumeOptions });
          calls.at(-1)!.tempDirectoryExists = await stat(tempDirectory).then(
            () => true,
            () => false,
          );
          return {
            ...turn(resumed({ moveHead, committed })),
            ...(corrected
              ? {
                  resume: async (
                    correctionPrompt: string,
                    correctionOptions: unknown,
                  ) => {
                    calls.push({
                      kind: "resume",
                      prompt: correctionPrompt,
                      resumeOptions: correctionOptions,
                    });
                    return turn(corrected({ moveHead, committed }));
                  },
                }
              : {}),
          };
        },
      };
    },
    { provider },
  );
  // The model's commit moves the task branch head the sandbox reports.
  const moveHead = () => {
    harness.sandbox.head = committed;
  };
  harness.context.captureEvidence = async (item) => {
    (isStandardsEvidence(item)
      ? harness.standardsEvidence
      : harness.evidence
    ).push(item);
    if (!isStandardsEvidence(item)) numbered += 1;
    return {
      path: `evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
      absolutePath: `/state/evidence/check-retention-test/implementation-attempt-001-${numbered}.json`,
    };
  };
  const continuations: unknown[] = [];
  harness.context.recordContinuation = async (continuation) => {
    continuations.push(structuredClone(continuation));
  };
  const corrections: unknown[] = [];
  harness.context.recordCorrectionTurn = async (correction) => {
    corrections.push(structuredClone(correction));
  };
  return Object.assign(harness, {
    committed,
    calls,
    continuations,
    corrections,
  });
}

// Reviewers' real stdout for one turn each; see coordinator/fixtures/invalid-result.
export const fixture = (name: string) =>
  readFile(
    new URL(`./fixtures/invalid-result/${name}`, import.meta.url),
    "utf8",
  );

// A resumed turn that makes the commit an implementation phase needs, then reports `stdout`.
export const committingTurn =
  (stdout: string) =>
  ({ moveHead, committed }: TurnHelpers) => {
    moveHead();
    return { stdout, commits: [{ sha: committed }] };
  };

export const resumePrompts = (harness: { calls: Call[] }) =>
  harness.calls.filter((call) => call.kind === "resume");

export const IMPLEMENTED =
  '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>';
export const CONTINUATION_PROMPT =
  "You ended without a result. Finish the task and give exactly one result as your final output, in its `report` member.";
export const BLOCK_PRESENT_PROMPT = /Your result could not be used/;

export const block = (json: string) =>
  `<factory-result>${json}</factory-result>`;
// A fitting block, and the resumed turn that reports it, for each model phase.
export const RESUMED_FOR = {
  implementation: committingTurn(IMPLEMENTED),
  correction: committingTurn(IMPLEMENTED),
  review: () => ({ stdout: block('{"result":"reviewed","summary":"Spec"}') }),
};

// Narrowers for what the harness records as `unknown` (`asRecord` is in `sandcastle-runner-fakes.ts`): each fails the test on another shape.
export function asString(value: unknown): string {
  assert.ok(typeof value === "string", `not a string: ${typeof value}`);
  return value;
}
// The prompt of the resume call at `index`.
export function resumePrompt(harness: { calls: Call[] }, index: number) {
  return asString(resumePrompts(harness)[index]?.prompt);
}

// How many evidence artifacts the last continuation record names.
export function lastContinuationEvidenceCount(harness: {
  continuations: unknown[];
}) {
  const evidence = asRecord(harness.continuations.at(-1)).evidence;
  assert.ok(Array.isArray(evidence), "the continuation names no evidence");
  return evidence.length;
}
