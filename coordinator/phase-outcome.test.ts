// What `finishPhase` requires of an implementation or correction that stopped for a human: it may end after edits,
// but a moved head needs a recorded commit, and the error names which kind of stop it was. A blocked review keeps
// the head the reviewer left, as a review question does.
import assert from "node:assert/strict";
import test from "node:test";
import { finishPhase } from "./phase-outcome.ts";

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
