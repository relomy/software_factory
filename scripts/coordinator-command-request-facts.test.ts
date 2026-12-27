// The fallback run record of an unattended run: the line `coordinatorArgs` builds still names the repository and number.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { requestFactsOf } from "../coordinator/cli-request-facts.ts";
import { exploreFixture } from "../coordinator/explore-fixtures.ts";
import { fallbackRunRecord } from "../coordinator/run-record.ts";
import { coordinatorArgs } from "./coordinator-command.ts";

// The line `coordinatorArgs` builds for an unattended run carries the writer flags that only `main` consumes; the
// fallback record still names the repository and number, and holds none of those flags' values.
for (const [operation, expected] of [
  [
    "implement",
    { operation: "implement", taskId: "github-owner-project-issue-9" },
  ],
  ["review", { operation: "review", taskId: null }],
  ["explore", { operation: "explore", taskId: null }],
  ["update-branch", { operation: "update-branch", taskId: null }],
] as const) {
  test(`an unattended ${operation} request line still names its repository and number`, async (t) => {
    const repo = (await exploreFixture(t)).args[2];
    assert.ok(repo !== undefined, "the fixture names its checkout");
    const line = coordinatorArgs({
      OPERATION: operation,
      NUMBER: "9",
      FORWARDED_CHECKOUT: repo,
      HOME: "/home/runner",
      CLAUDE_TOKEN_FILE: "/private/token",
      APP_KEY_FILE: "/private/app-key.pem",
      APP_CLIENT_ID: "Iv1.secretclientid",
      APP_SLUG: "secret-app-slug",
    }).slice(1);
    const request = requestFactsOf(line);
    assert.deepEqual(request, {
      ...expected,
      repository: "owner/project",
      number: 9,
    });
    const record = JSON.stringify(fallbackRunRecord(request, 1));
    for (const value of ["app-key.pem", "secretclientid", "secret-app-slug"])
      assert.ok(!record.includes(value), value);
  });
}
