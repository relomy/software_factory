// What `setupFailureOf` takes from a thrown error: the failed setup command it carries, and nothing else.
import assert from "node:assert/strict";
import test from "node:test";
import { setupFailureOf, type SetupFailure } from "./sandbox-setup.ts";

const failure = {
  command: "pnpm install",
  exitCode: 1,
  output: "boom",
  hint: "run it again",
  commit: "a".repeat(40),
} satisfies SetupFailure;

test("an error that carries a setup failure yields it", () => {
  assert.deepEqual(setupFailureOf({ setupFailure: failure }), failure);
  assert.deepEqual(
    setupFailureOf({
      setupFailure: { command: "make", exitCode: null, output: "" },
    }),
    { command: "make", exitCode: null, output: "" },
  );
});

for (const [name, error] of [
  ["a thrown text", "setup failed"],
  ["no value", undefined],
  ["an error with no setup failure", new Error("setup failed")],
  ["a setup failure that is text", { setupFailure: "failed" }],
  [
    "a setup failure with no command",
    { setupFailure: { ...failure, command: undefined } },
  ],
  [
    "a setup failure with no output",
    { setupFailure: { ...failure, output: undefined } },
  ],
  [
    "a setup failure with no exit code",
    { setupFailure: { command: "make", output: "" } },
  ],
  [
    "a setup failure with an exit code of text",
    { setupFailure: { ...failure, exitCode: "1" } },
  ],
  [
    "a setup failure with a hint that is not text",
    { setupFailure: { ...failure, hint: 3 } },
  ],
  [
    "a setup failure with a commit that is not text",
    { setupFailure: { ...failure, commit: 3 } },
  ],
] as const)
  test(`${name} carries no setup failure, so the error is an ordinary one`, () => {
    assert.equal(setupFailureOf(error), undefined);
  });
