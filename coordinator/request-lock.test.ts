import assert from "node:assert/strict";
import test from "node:test";
import { lockRequestConversation } from "./request-lock.ts";

test("an accepted request's conversation is locked, and nothing is reported", async () => {
  const reported: string[] = [];
  const locked: number[] = [];
  await lockRequestConversation(
    {
      lockConversation: async ({ number }) => {
        locked.push(number);
        return "locked";
      },
    },
    { kind: "issue", number: 7 },
    (line) => reported.push(line)
  );
  assert.deepEqual(locked, [7]);
  assert.deepEqual(reported, []);
});

test("a conversation that is already locked is carried on without a report", async () => {
  const reported: string[] = [];
  await lockRequestConversation(
    { lockConversation: async () => "already-locked" },
    { kind: "pull request", number: 12 },
    (line) => reported.push(line)
  );
  assert.deepEqual(reported, []);
});

test("a failed lock is reported and does not stop the request", async () => {
  const reported: string[] = [];
  await lockRequestConversation(
    {
      lockConversation: async () => {
        throw new Error("GitHub returned HTTP status 403");
      },
    },
    { kind: "issue", number: 7 },
    (line) => reported.push(line)
  );
  assert.deepEqual(reported, [
    "Could not lock the conversation of issue #7 (GitHub returned HTTP status 403); the run continues, and only trusted authors' text reaches the model",
  ]);
});
