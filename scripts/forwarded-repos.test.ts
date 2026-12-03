import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  forwardedRepos,
  isForwardedRequest,
  resolveForwardedRepo,
} from "./forwarded-repos.ts";

const dashboard = "relomy/dk_dashboard";
const results = "relomy/dk_results";

function allVariables() {
  return {
    FACTORY_DASHBOARD_CHECKOUT: "/runner/dashboard",
    FACTORY_DASHBOARD_WRITER_TOKEN_FILE: "/runner/dashboard-token",
    FACTORY_RESULTS_CHECKOUT: "/runner/results",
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
        checkoutVariable: "FACTORY_DASHBOARD_CHECKOUT",
        writerTokenFileVariable: "FACTORY_DASHBOARD_WRITER_TOKEN_FILE",
      },
      [results]: {
        operations: ["implement", "explore", "review"],
        checkoutVariable: "FACTORY_RESULTS_CHECKOUT",
      },
    }
  );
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

test("resolves the checkout and writer token file named by the registry", () => {
  assert.deepEqual(
    resolveForwardedRepo(dashboard, "review", {
      FACTORY_DASHBOARD_CHECKOUT: "/runner/dashboard",
      FACTORY_DASHBOARD_WRITER_TOKEN_FILE: "/runner/dashboard-token",
      FACTORY_RESULTS_CHECKOUT: "/runner/results",
      FACTORY_RESULTS_WRITER_TOKEN_FILE: "/runner/results-token",
    }),
    {
      checkout: "/runner/dashboard",
      writerTokenFile: "/runner/dashboard-token",
    }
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

test("DK Results resolves App configuration for every forwarded operation", () => {
  for (const operation of ["implement", "explore", "review"]) {
    assert.deepEqual(resolveForwardedRepo(results, operation, allVariables()), {
      checkout: "/runner/results",
      appKeyFile: "/runner/private/key.pem",
      appClientId: "fixture-app-id",
      appSlug: "fixture-app",
    });
  }
});

test("DK Results refuses absent or malformed App configuration even with a legacy writer file", () => {
  for (const [name, value] of [
    ["FACTORY_APP_KEY_FILE", "relative.pem"],
    ["FACTORY_APP_CLIENT_ID", ""],
    ["FACTORY_APP_SLUG", "fixture\nother=value"],
  ] as const) {
    assert.throws(
      () =>
        resolveForwardedRepo(results, "explore", {
          ...allVariables(),
          FACTORY_RESULTS_WRITER_TOKEN_FILE: "/runner/retired-token",
          [name]: value,
        }),
      new RegExp(name, "u")
    );
  }
});

test("names the missing or relative variable instead of returning an empty path", () => {
  for (const [name, value] of [
    ["FACTORY_DASHBOARD_CHECKOUT", undefined],
    ["FACTORY_DASHBOARD_CHECKOUT", ""],
    ["FACTORY_DASHBOARD_CHECKOUT", "relative/path"],
    ["FACTORY_DASHBOARD_WRITER_TOKEN_FILE", undefined],
    ["FACTORY_DASHBOARD_WRITER_TOKEN_FILE", "token"],
    ["FACTORY_DASHBOARD_CHECKOUT", "/runner/a\nb"],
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

test("the step prints the resolved paths as step outputs and refuses otherwise", () => {
  const ok = runCli({
    TARGET_REPO: results,
    OPERATION: "explore",
    FORWARDED_VARS: JSON.stringify(allVariables()),
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    ok.stdout,
    "checkout=/runner/results\napp_key_file=/runner/private/key.pem\napp_client_id=fixture-app-id\napp_slug=fixture-app\n"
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
