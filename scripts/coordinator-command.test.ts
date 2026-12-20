import assert from "node:assert/strict";
import test from "node:test";
import { coordinatorArgs } from "./coordinator-command.ts";

const env = {
  OPERATION: "review",
  NUMBER: "5",
  FORWARDED_CHECKOUT: "/served-repo",
  HOME: "/home/factory",
  CLAUDE_TOKEN_FILE: "/private dir/token",
  APP_KEY_FILE: "/private key.pem",
  APP_CLIENT_ID: "Iv23fixtureclient",
  APP_SLUG: "fixture-app",
};

function expected(command: string, target: string, extra: string[] = []) {
  return [
    "coordinator/cli.ts",
    command,
    target,
    "5",
    "--repo",
    "/served-repo",
    "--runner",
    "sandcastle",
    "--deadline-minutes",
    "30",
    "--codex-home",
    "/home/factory/.local/share/software-factory/codex-home",
    "--claude-token-file",
    "/private dir/token",
    "--unattended",
    "--writer-app-key-file",
    "/private key.pem",
    "--writer-app-client-id",
    "Iv23fixtureclient",
    "--writer-app-slug",
    "fixture-app",
    ...extra,
  ];
}

test("the command names no model and passes both credentials, whatever the operation", () => {
  for (const [operation, command, target, extra] of [
    ["implement", "run", "--issue", ["--route-saved-state"]],
    ["explore", "explore", "--issue", []],
    ["review", "review", "--pr", []],
  ] as const)
    assert.deepEqual(
      coordinatorArgs({ ...env, OPERATION: operation }),
      expected(command, target, [...extra]),
    );
});

test("a set Langfuse env file wraps the coordinator with the loader", () => {
  assert.deepEqual(
    coordinatorArgs({ ...env, LANGFUSE_ENV_FILE: "/synthetic/env" }),
    [
      "scripts/with-langfuse-env.ts",
      "/synthetic/env",
      "--",
      "node",
      ...expected("review", "--pr"),
    ],
  );
  assert.equal(
    coordinatorArgs({ ...env, LANGFUSE_ENV_FILE: "" })[0],
    "coordinator/cli.ts",
  );
});

test("an unknown operation or a missing input throws", () => {
  assert.throws(
    () => coordinatorArgs({ ...env, OPERATION: "triage" }),
    /Unknown operation/,
  );
  assert.throws(
    () => coordinatorArgs({ ...env, FORWARDED_CHECKOUT: "" }),
    /FORWARDED_CHECKOUT/,
  );
});

test("the receiver's Actions run id and attempt reach the coordinator", () => {
  assert.deepEqual(
    coordinatorArgs({ ...env, GITHUB_RUN_ID: "99", GITHUB_RUN_ATTEMPT: "2" }),
    expected("review", "--pr", [
      "--actions-run-id",
      "99",
      "--actions-run-attempt",
      "2",
    ]),
  );
});

test("a run outside Actions passes no Actions run", () => {
  assert.deepEqual(coordinatorArgs(env), expected("review", "--pr"));
});

test("only a Review carries the receiver's Actions run (Explore's parser rejects the flags)", () => {
  for (const operation of ["implement", "explore"])
    assert.ok(
      !coordinatorArgs({
        ...env,
        OPERATION: operation,
        GITHUB_RUN_ID: "99",
        GITHUB_RUN_ATTEMPT: "2",
      }).some((argument) => argument.startsWith("--actions-run")),
      operation,
    );
});
