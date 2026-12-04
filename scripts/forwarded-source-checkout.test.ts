import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchFailureMessage,
  prepareSourceCheckout,
} from "./forwarded-request.ts";
import { fixtureRepo } from "./test-inventory-fixture.ts";

test("a failed fetch says the writer token may lack access to the repository", () => {
  const message = fetchFailureMessage("relomy/dk_results");
  assert.match(message, /writer token may lack access to relomy\/dk_results/u);
  assert.doesNotMatch(message, /ghp_|github_pat_|Authorization|token file/u);
});

test("preparing the source checkout throws the access message when the fetch fails", async () => {
  const repository = "relomy/dk_results";
  const fixture = fixtureRepo({});
  try {
    fixture.run("git", [
      "remote",
      "add",
      "origin",
      `https://github.com/${repository}.git`,
    ]);
    // Redirect the GitHub URL to a path that does not exist: no network access.
    const env = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url./nonexistent/forwarded-source/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    };
    await assert.rejects(
      prepareSourceCheckout(repository, fixture.root, {
        assertActive: () => undefined,
        env,
        reject: () =>
          assert.fail("a missing path is not a credential rejection"),
      }),
      (error: Error) => error.message === fetchFailureMessage(repository)
    );
  } finally {
    fixture.dispose();
  }
});
