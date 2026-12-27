// A run that fails because the factory broke ends `failed`, not `needs-human` (#858, ADR 0009): a result block still
// invalid after the resume (implementation, correction, a review with a reviewer commit) and a reviewer's unusable
// pull request body. Each test runs the engine with the fixture runner and asserts the three outputs of one run: the saved
// end, the CLI summary and exit code, and the body the reporter received. A model question or blocker still ends
// `needs-human`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { describeEndedRun } from "./cli-output.ts";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { exitCodeOf, readRunOutcome } from "./run-outcome-read.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { text } from "./shape-parsers.ts";

// `describeEndedRun` takes any saved record; the inferred signature is narrower than what a saved JSON record is.
const describeEnded = describeEndedRun as (input: {
  state: unknown;
  stateDirectory: string;
}) => unknown;

const RAW = '{"result":"implemented","summary":"Trusted?"}</summary>';
const PARSE_ERROR = "Unexpected non-whitespace character after JSON";

function invalidResult(phase: string, head?: string) {
  const error: InvalidResultError & { modelWork?: { head: string } } =
    new InvalidResultError({
      phase,
      turns: [1, 2].map((turn) => ({
        kind: "invalid",
        error: PARSE_ERROR,
        blocks: [RAW],
        evidence: {
          path: `evidence/issue-9/${phase}-attempt-001-${turn}.json`,
          absolutePath: `/state/evidence/issue-9/${phase}-attempt-001-${turn}.json`,
        },
      })),
      head,
      commits: head ? [{ sha: head }] : [],
      message: `agent result did not contain valid JSON: ${PARSE_ERROR}`,
    });
  if (head) error.modelWork = { head };
  return error;
}

// A reporter that keeps the body it was asked to publish.
function capturingReport() {
  const bodies: string[] = [];
  return {
    bodies,
    report: {
      repo: "owner/repo",
      issue: 9,
      reporter: {
        async publish({ body }: { body: string }) {
          bodies.push(body);
          return { status: "published", commentId: 42 };
        },
      },
    },
  };
}

interface Ended {
  status?: string;
  reasonKind?: string;
}

// Runs the task with a scripted runner and reads the three outputs of the end.
async function endOf(
  script: (phase: string, context: PhaseContext, work: string) => unknown,
  setup: (work: string) => Promise<unknown> = async () => undefined,
) {
  let ended: { state: Ended; summary: unknown; bodies: string[] } | undefined;
  await environment(async ({ work, stateDirectory }) => {
    await setup(work);
    const { bodies, report } = capturingReport();
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (context.baseline) return { result: "passed" };
          return await script(phase, context, work);
        },
      },
      stateDirectory,
      options(work, fakeTracker([]), report),
    );
    ended = {
      state,
      summary: describeEnded({ state, stateDirectory }),
      bodies,
    };
  });
  return ended!;
}

function assertFault(
  { state, summary, bodies }: Awaited<ReturnType<typeof endOf>>,
  reasonKind: string,
) {
  assert.equal(state.status, "failed");
  assert.equal(state.reasonKind, reasonKind);
  assert.equal((summary as { status: string }).status, "failed");
  assert.equal(exitCodeOf(readRunOutcome(state)), 1);
  const [body] = bodies;
  assert.ok(body, "the end posts its report");
  assert.match(body, /factory fault, not a question for a human/);
  assert.doesNotMatch(body, /product question|needs a human/i);
}

test("an implementation result still invalid after the resume ends failed, not needs-human", async () => {
  const ended = await endOf((phase) => {
    if (phase === "implementation") throw invalidResult("implementation");
    return { result: "passed" };
  });
  assertFault(ended, "invalid-result");
});

test("a correction result still invalid after the resume ends failed", async () => {
  let implemented: string | undefined;
  const ended = await endOf(
    async (phase, context, work) => {
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "checks") return { result: "failed", findings: ["boom"] };
      implemented = await commit(work, "corrected\n");
      throw invalidResult("correction", implemented);
    },
    async (work) => {
      implemented = await commit(work, "two\n");
    },
  );
  assertFault(ended, "invalid-result");
});

test("a review with a reviewer commit that is still invalid ends failed", async () => {
  let implemented = "";
  let reviewed = "";
  const ended = await endOf(
    async (phase, _context, work) => {
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "checks") return { result: "passed" };
      reviewed = await commit(work, "three\n");
      throw invalidResult("review", reviewed);
    },
    async (work) => {
      implemented = await commit(work, "two\n");
    },
  );
  assertFault(ended, "invalid-result");
});

test("a reviewer commit with an unusable pull request body ends failed", async () => {
  let implemented = "";
  const ended = await endOf(
    async (phase, _context, work) => {
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "checks") return { result: "passed" };
      return {
        result: "reviewed",
        reviewedHead: implemented,
        head: await commit(work, "three\n"),
      };
    },
    async (work) => {
      implemented = await commit(work, "two\n");
    },
  );
  assertFault(ended, "invalid-pr-text");
  assert.match(text(ended.bodies[0], "body"), /pull request body it returned/);
});

test("a model question still ends needs-human and exits 3", async () => {
  const ended = await endOf((phase) => {
    if (phase === "implementation")
      return { result: "question", questions: ["Which behavior wins?"] };
    return { result: "passed" };
  });
  assert.equal(ended.state.status, "needs-human");
  assert.equal(ended.state.reasonKind, "question");
  assert.equal(exitCodeOf(readRunOutcome(ended.state)), 3);
  assert.match(text(ended.bodies[0], "body"), /product question/);
});
