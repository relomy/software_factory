import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCoordinatorCommand } from "./coordinator-command.ts";

const env = {
  FACTORY_REPOSITORY: "example/app",
  FACTORY_NUMBER: "12",
  FACTORY_CHECKOUT: "/home/f/checkouts/example/app",
  FACTORY_APP_KEY_FILE: "/keys/app.pem",
  FACTORY_APP_CLIENT_ID: "Iv1.abc",
  FACTORY_APP_SLUG: "factory-app",
  FACTORY_DEADLINE_MINUTES: "45",
};
const cli = fileURLToPath(new URL("../coordinator/cli.ts", import.meta.url));
const wrapper = fileURLToPath(
  new URL("./with-langfuse-env.mjs", import.meta.url),
);
const writer = [
  ...["--writer-app-key-file", "/keys/app.pem"],
  ...["--writer-app-client-id", "Iv1.abc"],
  ...["--writer-app-slug", "factory-app"],
];

test("implement runs the issue and routes saved state", () => {
  assert.deepEqual(buildCoordinatorCommand("implement", env, "node"), {
    command: "node",
    args: [
      ...[cli, "run", "--repo", env.FACTORY_CHECKOUT, "--issue", "12"],
      ...["--runner", "sandcastle", ...writer],
      ...["--deadline-minutes", "45", "--route-saved-state"],
    ],
  });
});

test("explore runs the investigation without routing saved state", () => {
  assert.deepEqual(buildCoordinatorCommand("explore", env, "node").args, [
    ...[cli, "explore", "--repo", env.FACTORY_CHECKOUT, "--issue", "12"],
    ...["--runner", "sandcastle", ...writer, "--deadline-minutes", "45"],
  ]);
});

test("review names the pull request", () => {
  assert.deepEqual(buildCoordinatorCommand("review", env, "node").args, [
    ...[cli, "review", "--pr", "12", "--repo", env.FACTORY_CHECKOUT],
    ...["--runner", "sandcastle", ...writer, "--deadline-minutes", "45"],
  ]);
});

test("the Claude token file is passed when set", () => {
  const { args } = buildCoordinatorCommand(
    "implement",
    { ...env, FACTORY_CLAUDE_TOKEN_FILE: "/keys/claude" },
    "node",
  );
  assert.deepEqual(args.slice(args.indexOf("--claude-token-file"), -3), [
    "--claude-token-file",
    "/keys/claude",
  ]);
});

test("a Langfuse env file wraps the coordinator command", () => {
  const plain = buildCoordinatorCommand("review", env, "node");
  const wrapped = buildCoordinatorCommand(
    "review",
    { ...env, FACTORY_LANGFUSE_ENV_FILE: "/lf/env" },
    "node",
  );
  assert.deepEqual(wrapped, {
    command: "node",
    args: [wrapper, "/lf/env", "--", "node", ...plain.args],
  });
});

test("an unsupported operation or a bad environment is refused", () => {
  assert.throws(
    () => buildCoordinatorCommand("abandon", env),
    /Unsupported operation/u,
  );
  assert.throws(
    () => buildCoordinatorCommand("review", { ...env, FACTORY_NUMBER: "1;x" }),
    /FACTORY_NUMBER/u,
  );
  assert.throws(
    () =>
      buildCoordinatorCommand("review", { ...env, FACTORY_REPOSITORY: "bad" }),
    /FACTORY_REPOSITORY/u,
  );
  assert.throws(
    () =>
      buildCoordinatorCommand("review", { ...env, FACTORY_CHECKOUT: "rel" }),
    /absolute/u,
  );
  assert.throws(
    () =>
      buildCoordinatorCommand("review", {
        ...env,
        FACTORY_APP_KEY_FILE: undefined,
      }),
    /FACTORY_APP_KEY_FILE is required/u,
  );
});
