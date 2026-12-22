// The `conflict` phase of `update-branch`, through the real runner and the fake sandbox: the model edits files and
// commits nothing, and answers `resolved` or `needs-human` with the file and the choice.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { CONFLICT_STOP_FIELDS, resultShapeError } from "./result-shape.ts";
import { phaseResultSchema } from "./result-schema.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

const conflict = {
  title: "Change line 3",
  description: "Makes line 3 say something else.",
  baseBranch: "main",
  branch: "factory/task-1",
  files: ["a.txt"],
  history: { pullRequest: "abc pr edits line three", base: "def base edits" },
};

const block = (result: unknown) =>
  `<factory-result>${JSON.stringify(result)}</factory-result>`;

async function runConflict(turn: ModelTurn) {
  const harness = await agentPhaseHarness(turn);
  try {
    const context = phaseContext(harness.head, {
      ...harness.context,
      conflict,
    } as never);
    return {
      outcome: await harness.runner
        .run("conflict", context)
        .catch((error: unknown) => error as Error),
      harness,
    };
  } finally {
    await harness.cleanup();
  }
}

test("a resolved conflict leaves edited files and no commit", async () => {
  const { outcome } = await runConflict(async (turn) => {
    void turn;
    return {
      stdout: block({ result: "resolved", summary: "kept both lines" }),
      commits: [],
      iterations: [{}],
    };
  });
  assert.deepEqual(outcome, { result: "resolved", summary: "kept both lines" });
});

test("an unsure model answers needs-human with the file and the choice", async () => {
  const { outcome } = await runConflict(async () => ({
    stdout: block({
      result: "needs-human",
      file: "a.txt",
      question: "Keep the base's timeout or the pull request's?",
    }),
    commits: [],
    iterations: [{}],
  }));
  assert.deepEqual(outcome, {
    result: "needs-human",
    file: "a.txt",
    question: "Keep the base's timeout or the pull request's?",
  });
});

test("a conflict phase that commits is refused", async () => {
  const harness = await agentPhaseHarness(async () => {
    harness.sandbox.head = "2".repeat(40);
    return {
      stdout: block({ result: "resolved", summary: "done" }),
      commits: [{ sha: "2".repeat(40) }],
      iterations: [{}],
    };
  });
  try {
    await assert.rejects(
      harness.runner.run(
        "conflict",
        phaseContext(harness.head, { ...harness.context, conflict } as never),
      ),
      /must not create commits/u,
    );
  } finally {
    await harness.cleanup();
  }
});

test("a result that stays invalid after the runner's resume fails the phase", async () => {
  const resumes: string[] = [];
  const bad = {
    stdout: block({ result: "needs-human", file: "a.txt" }),
    commits: [],
    iterations: [{}],
    resume: async (prompt: string) => {
      resumes.push(prompt);
      return {
        stdout: block({ result: "needs-human", file: "a.txt" }),
        commits: [],
        iterations: [{}],
        resume: async () => {
          throw new Error("no second resume");
        },
      };
    },
  };
  const { outcome } = await runConflict(async () => bad);
  assert.ok(outcome instanceof Error, "the phase failed");
  assert.ok(resumes.length >= 1, "the model was resumed");
});

test("the title and description reach the model as prompt arguments only, with the files and both histories", async () => {
  let received: Parameters<ModelTurn>[0] | undefined;
  await runConflict(async (turn) => {
    received = turn;
    return {
      stdout: block({ result: "resolved", summary: "ok" }),
      commits: [],
      iterations: [{}],
    };
  });
  assert.ok(received);
  assert.match(received.promptFile, /conflict\.md$/u);
  const template = readFileSync(received.promptFile, "utf8");
  assert.doesNotMatch(template, /Change line 3/u);
  assert.equal(received.promptArgs.pullRequestTitle, "Change line 3");
  assert.equal(
    received.promptArgs.pullRequestDescription,
    "Makes line 3 say something else.",
  );
  assert.match(received.promptArgs.conflictedFiles ?? "", /a\.txt/u);
  assert.match(received.promptArgs.pullRequestHistory ?? "", /pr edits/u);
  assert.match(received.promptArgs.baseHistory ?? "", /base edits/u);
});

test("the schema and the shape check name the same needs-human fields", () => {
  const schema = phaseResultSchema("conflict") as {
    properties: { report: { anyOf: { required: string[] }[] } };
  };
  const stop = schema.properties.report.anyOf.find((branch) =>
    branch.required.includes("question"),
  );
  assert.deepEqual(stop?.required, ["result", ...CONFLICT_STOP_FIELDS]);
  for (const field of CONFLICT_STOP_FIELDS) {
    const value = { result: "needs-human", file: "a", question: "q" };
    assert.equal(resultShapeError("conflict", value), undefined);
    assert.match(
      resultShapeError("conflict", { ...value, [field]: " " }) ?? "",
      new RegExp(field, "u"),
    );
  }
  assert.match(
    resultShapeError("conflict", { result: "implemented" }) ?? "",
    /Unsupported conflict result/u,
  );
});
