// An allowlisted review on a Sandcastle without the native `machServices` option stops; it never runs on without the grant.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { sandcastleSupportsGrant } from "./browser-grant.ts";
import { withBrowserRunner } from "./browser-review-fixtures.ts";

const unsupported = () => false;

test("an allowlisted review on a Sandcastle without machServices stops with what to run", async () => {
  await assert.rejects(
    withBrowserRunner({ supportsGrant: unsupported }, async () =>
      assert.fail("no runner may be built")
    ),
    {
      message:
        "relomy/dk_dashboard is on the browser validation allowlist, but the installed @ai-hero/sandcastle does not support the `machServices` option (0.15.0 or later). Run `npm run setup` in the coordinator checkout to install the pinned version, then request the run again.",
    }
  );
});

test("a repository off the allowlist runs on a Sandcastle without machServices", () =>
  withBrowserRunner(
    {
      origin: "https://github.com/relomy/dk_results.git",
      supportsGrant: unsupported,
    },
    async (harness) => {
      assert.equal((await harness.review()).result, "reviewed");
    }
  ));

for (const { name, runKind } of [
  { name: "an Explore run", runKind: { exploration: true } },
  { name: "a publication recovery", runKind: { checksOnly: true } },
])
  test(`${name}, which has no review, runs on a Sandcastle without machServices`, async () => {
    await withBrowserRunner(
      { runKind, supportsGrant: unsupported },
      async () => {}
    );
  });

test("a Sandcastle that ignores machServices, as 0.14.0 does, lacks the grant", () => {
  assert.equal(
    sandcastleSupportsGrant(() => ({})),
    false
  );
});

test("a Sandcastle that refuses the machServices probe supports the grant", () => {
  assert.equal(
    sandcastleSupportsGrant(() => {
      throw new Error(
        'seatbelt(): machServices.lookup has an invalid Mach service name "*".'
      );
    }),
    true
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

test("the installed Sandcastle 0.18.0 has the grant", () => {
  assert.equal(sandcastleSupportsGrant(), true);
});
