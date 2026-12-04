import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  forwardedRepos,
  isForwardedRequest,
  resolveForwardedRepo,
  standardCheckoutPath,
} from "./forwarded-repos.ts";

const dashboard = "relomy/dk_dashboard";
const results = "relomy/dk_results";

function allVariables() {
  return {
    FACTORY_APP_KEY_FILE: "/runner/private/key.pem",
    FACTORY_APP_CLIENT_ID: "fixture-app-id",
    FACTORY_APP_SLUG: "fixture-app",
  };
}

test("registers exactly the repositories and operations forwarded today", () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(forwardedRepos).map(([name, entry]) => [
        name,
        { ...entry },
      ])
    ),
    {
      [dashboard]: {
        operations: ["implement", "explore", "review"],
      },
      [results]: {
        operations: ["implement", "explore", "review"],
      },
    }
  );
});

test("the standard checkout path is the home directory plus owner/repo", () => {
  assert.equal(
    standardCheckoutPath(results, "/Users/operator"),
    "/Users/operator/.local/share/software-factory/checkouts/relomy/dk_results"
  );
  for (const home of [undefined, "", "relative/home", "/Users/a\nb"])
    assert.throws(() => standardCheckoutPath(results, home), /home directory/u);
});

test("admits only registered repository and operation pairs", () => {
  for (const [name, entry] of Object.entries(forwardedRepos))
    for (const operation of entry.operations)
      assert.ok(isForwardedRequest(name, operation), `${name}:${operation}`);
  for (const [repository, operation] of [
    [results, "abandon"],
    ["relomy/software_factory", "review"],
    ["elsewhere/dk_dashboard", "review"],
    [dashboard, "abandon"],
    ["constructor", "explore"],
    ["__proto__", "explore"],
    ["", "explore"],
  ] as const)
    assert.ok(
      !isForwardedRequest(repository, operation),
      `${repository}:${operation}`
    );
});

test("refuses an unregistered pair before reading any variable", () => {
  assert.throws(
    () => resolveForwardedRepo(results, "abandon", allVariables()),
    /Unsupported forwarded factory request/u
  );
  assert.throws(
    () => resolveForwardedRepo("relomy/other", "explore", allVariables()),
    /Unsupported forwarded factory request/u
  );
});

test("every registered repository resolves the App configuration for every operation", () => {
  for (const repository of [dashboard, results])
    for (const operation of ["implement", "explore", "review"])
      assert.deepEqual(
        resolveForwardedRepo(repository, operation, allVariables()),
        {
          appKeyFile: "/runner/private/key.pem",
          appClientId: "fixture-app-id",
          appSlug: "fixture-app",
        }
      );
});

test("the registry names no writer token file or checkout variable for any repository", () => {
  for (const entry of Object.values(forwardedRepos))
    assert.deepEqual(Object.keys(entry).sort(), ["operations"]);
});

test("a repository refuses absent or malformed App configuration", () => {
  for (const [name, value] of [
    ["FACTORY_APP_KEY_FILE", "relative.pem"],
    ["FACTORY_APP_CLIENT_ID", ""],
    ["FACTORY_APP_SLUG", "fixture\nother=value"],
  ] as const) {
    for (const repository of [dashboard, results])
      assert.throws(
        () =>
          resolveForwardedRepo(repository, "explore", {
            ...allVariables(),
            [name]: value,
          }),
        new RegExp(name, "u")
      );
  }
});

test("names the missing or relative variable instead of returning an empty path", () => {
  for (const [name, value] of [
    ["FACTORY_APP_KEY_FILE", undefined],
    ["FACTORY_APP_KEY_FILE", ""],
    ["FACTORY_APP_KEY_FILE", "relative/path"],
    ["FACTORY_APP_KEY_FILE", "/runner/a\nb"],
  ] as const) {
    const variables: Record<string, string | undefined> = allVariables();
    variables[name] = value;
    assert.throws(
      () => resolveForwardedRepo(dashboard, "explore", variables),
      (error: Error) =>
        error.message.includes(name) &&
        error.message.includes(dashboard) &&
        !error.message.includes("relative/path")
    );
  }
});

function runCli(env: Record<string, string>) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./forwarded-repos.ts", import.meta.url))],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" }
  );
  return result;
}

test("the step prints the standard checkout and resolved paths as step outputs and refuses otherwise", () => {
  const ok = runCli({
    HOME: "/Users/operator",
    TARGET_REPO: results,
    OPERATION: "explore",
    FORWARDED_VARS: JSON.stringify(allVariables()),
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    ok.stdout,
    "checkout=/Users/operator/.local/share/software-factory/checkouts/relomy/dk_results\napp_key_file=/runner/private/key.pem\napp_client_id=fixture-app-id\napp_slug=fixture-app\n"
  );
  for (const env of [
    { TARGET_REPO: results, OPERATION: "abandon", FORWARDED_VARS: "{}" },
    { TARGET_REPO: dashboard, OPERATION: "review", FORWARDED_VARS: "{}" },
    { TARGET_REPO: dashboard, OPERATION: "review", FORWARDED_VARS: "[" },
  ]) {
    const refused = runCli(env);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /forwarded|variable/iu);
  }
});
