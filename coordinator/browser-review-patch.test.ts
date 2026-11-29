// An allowlisted review on a Sandcastle without the coordinator's patch stops; it never runs on without the grant.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { sandcastleSupportsGrant } from "./browser-grant.ts";
import { withBrowserRunner } from "./browser-review-fixtures.ts";
import { unpatchedSkipReason } from "./seatbelt-mach-fixtures.ts";

const unpatched = () => false;

test("an allowlisted review on an unpatched Sandcastle stops with what to run", async () => {
  await assert.rejects(
    withBrowserRunner({ supportsGrant: unpatched }, async () =>
      assert.fail("no runner may be built")
    ),
    {
      message:
        "relomy/dk_dashboard is on the browser validation allowlist, but the installed @ai-hero/sandcastle lacks the coordinator's `machServicePrefixes` patch. Run `npm run setup` in the coordinator checkout (an install with `--ignore-scripts` skips the patch), then request the run again.",
    }
  );
});

test("a repository off the allowlist runs on an unpatched Sandcastle", () =>
  withBrowserRunner(
    {
      origin: "https://github.com/relomy/dk_results.git",
      supportsGrant: unpatched,
    },
    async (harness) => {
      assert.equal((await harness.review()).result, "reviewed");
    }
  ));

for (const { name, runKind } of [
  { name: "an Explore run", runKind: { exploration: true } },
  { name: "a publication recovery", runKind: { checksOnly: true } },
])
  test(`${name}, which has no review, runs on an unpatched Sandcastle`, async () => {
    await withBrowserRunner(
      { runKind, supportsGrant: unpatched },
      async () => {}
    );
  });

test("a Sandcastle that ignores the option, as the published one does, lacks the grant", () => {
  assert.equal(
    sandcastleSupportsGrant(() => ({})),
    false
  );
});

test("a failure that is not the option's own refusal does not count as support", () => {
  assert.equal(
    sandcastleSupportsGrant(() => {
      throw new Error("Seatbelt unavailable");
    }),
    false
  );
});

test(
  "the installed, patched Sandcastle has the grant",
  { skip: unpatchedSkipReason() },
  () => {
    assert.equal(sandcastleSupportsGrant(), true);
  }
);
