import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeGh } from "./gh-fake.ts";
import {
  CONVERSATION_LOCK_OPERATIONS,
  INLINE_REVIEW_OPERATIONS,
  REQUEST_EVENT_OPERATION,
} from "./writer-failure.ts";

const failure = (status?: number) =>
  Object.assign(new Error("boom"), status === undefined ? {} : { status });
const REJECTED = /fakeGh stopped.*after.*api first.*keepsGoingAfterFailure/su;

for (const status of [403, 404, 422, 500, undefined]) {
  test(`the fake rejects the next call after a failure with ${status ?? "no status"}`, async () => {
    const gh = fakeGh({ first: failure(status), second: "ok" });
    await assert.rejects(gh(["api", "first"]), /boom/u);
    await assert.rejects(gh(["api", "second"]), REJECTED);
    assert.equal(gh.calls.length, 2);
  });
}

const tolerated: [string, string, number | undefined, string?][] = [
  ["a refused conversation lock", CONVERSATION_LOCK_OPERATIONS.lock, 403],
  ["a refused conversation lock read", CONVERSATION_LOCK_OPERATIONS.read, 410],
  ["a refused reference read", "explore reference read", 404],
  ["a missing source issue", "read source issue", 404],
  ["a failed inline review post", INLINE_REVIEW_OPERATIONS.post, 422],
  [
    "a failed inline review call with no status",
    INLINE_REVIEW_OPERATIONS.files,
    undefined,
  ],
  ["a refused request event read", REQUEST_EVENT_OPERATION, 401],
  ["a missing activity label", "activity label read", 404, "agent:in-progress"],
];
for (const [name, operation, status, activityLabel] of tolerated) {
  test(`the fake answers the next call after ${name}`, async () => {
    const gh = fakeGh({ first: failure(status), second: "ok" });
    await assert.rejects(gh(["api", "first"], { operation, activityLabel }));
    assert.equal(await gh(["api", "second"]), "ok");
  });
}

test("a 401 on a tolerated operation still stops the fake", async () => {
  const gh = fakeGh({ first: failure(401), second: "ok" });
  await assert.rejects(
    gh(["api", "first"], { operation: INLINE_REVIEW_OPERATIONS.post }),
  );
  await assert.rejects(gh(["api", "second"]), REJECTED);
});

test("a 500 on a refused-lock operation still stops the fake", async () => {
  const gh = fakeGh({ first: failure(500), second: "ok" });
  await assert.rejects(
    gh(["api", "first"], { operation: CONVERSATION_LOCK_OPERATIONS.lock }),
  );
  await assert.rejects(gh(["api", "second"]), REJECTED);
});

test("with the opt-out the fake answers after a failure", async () => {
  const gh = fakeGh(
    { first: failure(403), second: "ok" },
    { keepsGoingAfterFailure: true },
  );
  await assert.rejects(gh(["api", "first"]));
  assert.equal(await gh(["api", "second"]), "ok");
});
