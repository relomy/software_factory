// What `finishPhase` requires of an implementation or correction that stopped for a human: it may end after edits,
// but a moved head needs a recorded commit, and the error names which kind of stop it was. A blocked review keeps
// the head the reviewer left, as a review question does.
import assert from "node:assert/strict";
import test from "node:test";
import { finishPhase, modelWorkOf, type ModelWork } from "./phase-outcome.ts";
import { normalizeResult } from "./phase-result.ts";
import { assessReview } from "./review-evidence.ts";

const beforeHead = "a".repeat(40);
const movedHead = "b".repeat(40);

function readers(head: string) {
  return {
    readHead: async () => head,
    readWorkingTreeStatus: async () => "",
    summarizeUncommittedChanges: async () => undefined,
  };
}

const stops = {
  question: {
    output: { result: "question", questions: ["Which one?"] },
    error: "asked a question",
  },
  blocked: {
    output: { result: "blocked", blocker: "Hook rejects the commit." },
    error: "reported a blocker",
  },
};

for (const phase of ["implementation", "correction"])
  test(`${phase}: a blocked result that also carries questions is refused, because blocked and question are exclusive`, async () => {
    await assert.rejects(
      finishPhase(
        phase,
        {
          result: { commits: [] },
          output: {
            result: "blocked",
            blocker: "Hook rejects the commit.",
            questions: ["Which format?"],
          },
          beforeHead,
        },
        readers(beforeHead),
      ),
      {
        message: `${phase} blocked result cannot carry "questions"; ask a question instead and give the blocker as context`,
      },
    );
  });

test("review: a blocked result keeps its blocker, the head the reviewer left and its review text", async () => {
  const output = {
    result: "blocked",
    blocker: "Unverified: the header link opens the live view.",
    summary: "**No code changed:** 0 fixes",
    details: "Spec\n- Unverified: the server did not start.",
  };
  const finished: unknown = await finishPhase(
    "review",
    { result: { commits: [] }, output, beforeHead },
    readers(movedHead),
  );
  assert.deepEqual(finished, { ...output, head: movedHead });
});

for (const phase of ["implementation", "correction"])
  for (const [kind, { output, error }] of Object.entries(stops)) {
    test(`${phase}: a ${kind} that moved the head without a recorded commit is refused`, async () => {
      await assert.rejects(
        finishPhase(
          phase,
          { result: { commits: [] }, output, beforeHead },
          readers(movedHead),
        ),
        {
          message: `${phase} ${error} after moving the head without a recorded commit`,
        },
      );
    });

    test(`${phase}: a ${kind} after a recorded commit keeps the moved head`, async () => {
      const finished: unknown = await finishPhase(
        phase,
        { result: { commits: [{ sha: movedHead }] }, output, beforeHead },
        readers(movedHead),
      );
      assert.deepEqual(finished, { ...output, head: movedHead });
    });
  }

// A reviewed output through `finishPhase`, then `normalizeResult` and the gate, as the engine runs them.
async function testFileCheckOf(extra: Record<string, unknown>) {
  const forwarded = await finishPhase(
    "review",
    {
      result: { commits: [] },
      output: { result: "reviewed", findings: [], criteria: [], ...extra },
      beforeHead,
    },
    readers(movedHead),
  );
  const review = normalizeResult("review", forwarded as { result: string });
  return {
    forwarded,
    check: assessReview(review, {
      diffTestFiles: ["a.test.ts"],
    }).testFileCheck,
  };
}

test("review: testFilesRead survives finishPhase, so a diff with test files reads as read", async () => {
  const { check } = await testFileCheckOf({ testFilesRead: ["a.test.ts"] });
  assert.equal(check, "read");
});

test("review: a reviewed output without testFilesRead over a diff with test files is unread", async () => {
  const { check } = await testFileCheckOf({});
  assert.equal(check, "unread");
});

test("review: a malformed testFilesRead is not forwarded", async () => {
  const outputs = await Promise.all(
    ["a.test.ts", [1], null].map((bad) =>
      testFileCheckOf({ testFilesRead: bad }),
    ),
  );
  for (const { forwarded } of outputs)
    assert.equal("testFilesRead" in (forwarded as object), false);
});

test("modelWorkOf keeps the model work a thrown error carries and drops any of the wrong shape", () => {
  const work = {
    head: "a".repeat(40),
    summary: "done",
    choices: ["x"],
    blocker: "none",
    details: "d",
  } satisfies ModelWork;
  assert.deepEqual(modelWorkOf({ modelWork: work }), work);
  assert.deepEqual(modelWorkOf({ modelWork: {} }), {});
  for (const error of [
    undefined,
    "failed",
    new Error("failed"),
    { modelWork: "text" },
    { modelWork: null },
    { modelWork: { ...work, head: 3 } },
    { modelWork: { ...work, summary: 3 } },
    { modelWork: { ...work, blocker: {} } },
    { modelWork: { ...work, details: [] } },
    { modelWork: { ...work, choices: "x" } },
  ])
    assert.equal(modelWorkOf(error), undefined, JSON.stringify(error));
});

test("correction: completion with the head unmoved and a clean worktree is accepted on that head", async () => {
  const finished: unknown = await finishPhase(
    "correction",
    {
      result: { commits: [] },
      output: { result: "implemented", summary: "Nothing to fix." },
      beforeHead,
    },
    readers(beforeHead),
  );
  assert.deepEqual(finished, {
    result: "implemented",
    head: beforeHead,
    summary: "Nothing to fix.",
  });
});

test("correction: completion with the head unmoved and a dirty worktree is refused", async () => {
  await assert.rejects(
    finishPhase(
      "correction",
      {
        result: { commits: [] },
        output: { result: "implemented" },
        beforeHead,
      },
      { ...readers(beforeHead), readWorkingTreeStatus: async () => " M a.ts" },
    ),
    {
      message: "correction left uncommitted changes in the Sandcastle worktree",
    },
  );
});

test("implementation: completion with the head unmoved still needs a commit", async () => {
  await assert.rejects(
    finishPhase(
      "implementation",
      {
        result: { commits: [] },
        output: { result: "implemented" },
        beforeHead,
      },
      readers(beforeHead),
    ),
    {
      message:
        "implementation must create and commit its changes before reporting completion",
    },
  );
});

test("correction: completion on a moved head with no recorded commit is refused", async () => {
  await assert.rejects(
    finishPhase(
      "correction",
      {
        result: { commits: [] },
        output: { result: "implemented" },
        beforeHead,
      },
      readers(movedHead),
    ),
    {
      message:
        "correction must create and commit its changes before reporting completion",
    },
  );
});

test("correction: completion on the unmoved head after recording a commit is refused", async () => {
  await assert.rejects(
    finishPhase(
      "correction",
      {
        result: { commits: [{ sha: movedHead }] },
        output: { result: "implemented" },
        beforeHead,
      },
      readers(beforeHead),
    ),
    {
      message:
        "correction must create and commit its changes before reporting completion",
    },
  );
});
