import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { lockRequestConversation } from "./request-lock.ts";

const capture = (t: TestContext) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (...line: unknown[]) => {
    errors.push(line.join(" "));
  });
  return errors;
};

test("an accepted request's conversation is locked, and nothing is reported", async (t) => {
  const errors = capture(t);
  const locked: number[] = [];
  await lockRequestConversation(
    {
      lockConversation: async ({ number }) => {
        locked.push(number);
        return "locked";
      },
    },
    { kind: "issue", number: 7 }
  );
  assert.deepEqual(locked, [7]);
  assert.deepEqual(errors, []);
});

test("a conversation that is already locked is carried on without a report", async (t) => {
  const errors = capture(t);
  await lockRequestConversation(
    { lockConversation: async () => "already-locked" },
    { kind: "pull request", number: 12 }
  );
  assert.deepEqual(errors, []);
});

test("a failed lock is reported and does not stop the request", async (t) => {
  const errors = capture(t);
  await lockRequestConversation(
    {
      lockConversation: async () => {
        throw new Error("GitHub returned HTTP status 403");
      },
    },
    { kind: "issue", number: 7 }
  );
  assert.deepEqual(errors, [
    "Could not lock the conversation of issue #7 (GitHub returned HTTP status 403); the run continues, and only trusted authors' text reaches the model",
  ]);
});

test("a tracker that cannot lock is reported, not skipped silently", async (t) => {
  const errors = capture(t);
  await lockRequestConversation({}, { kind: "issue", number: 7 });
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /Could not lock the conversation of issue #7/u);
});
