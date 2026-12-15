// What the factory host must have before an allowlisted run starts: a Sandcastle with the native `machServices` option
// and the provisioned browser tooling. A run without either stops; it never runs on to a review that cannot use them.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sandcastleSupportsGrant } from "./browser-review-runner.ts";
import { withBrowserRunner } from "./browser-review-fixtures.ts";
import { locateBrowserTools } from "./browser-tools.ts";

const unsupported = () => false;

test("an allowlisted review on a Sandcastle without machServices stops with what to run", async () => {
  await assert.rejects(
    withBrowserRunner({ supportsGrant: unsupported }, async () =>
      assert.fail("no runner may be built"),
    ),
    {
      message:
        "relomy/dk_dashboard is on the browser validation allowlist, but the installed @ai-hero/sandcastle does not support the `machServices` option (0.15.0 or later). Run `npm run setup` in the coordinator checkout to install the pinned version, then request the run again.",
    },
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
    },
  ));

for (const { name, runKind } of [
  { name: "an Explore run", runKind: { exploration: true } },
  { name: "a publication recovery", runKind: { checksOnly: true } },
])
  test(`${name}, which has no review, runs on a Sandcastle without machServices and looks up no browser tooling`, async () => {
    await withBrowserRunner(
      {
        runKind,
        supportsGrant: unsupported,
        locateTools: () => {
          throw new Error("tooling must not be looked up");
        },
      },
      async () => {},
    );
  });

test("an allowlisted run with the browser tooling missing stops at run start, naming the home it checked and what to run", async () => {
  const hostHome = process.env.HOME;
  const home = await mkdtemp(join(tmpdir(), "factory-unprovisioned-home-"));
  process.env.HOME = home;
  try {
    await assert.rejects(
      withBrowserRunner({ locateTools: () => locateBrowserTools() }, async () =>
        assert.fail("no runner may be built"),
      ),
      {
        message: `relomy/dk_dashboard is on the browser validation allowlist, but the browser tooling check under the home directory ${home} failed: Browser tooling (Playwright 1.65.1 and its headless Chromium) is not provisioned at ${join(home, ".local/share/software-factory/browser-tools/playwright-1.65.1")}; run \`node coordinator/browser-tools.ts\` on this host`,
      },
    );
  } finally {
    process.env.HOME = hostHome;
    await rm(home, { recursive: true, force: true });
  }
});

// The probe's unsupported paths cannot be reached through the runner (the installed Sandcastle is fixed), so they are
// checked on the runner module's own export.
test("a Sandcastle that ignores machServices, as 0.14.0 does, lacks the grant", () => {
  assert.equal(
    sandcastleSupportsGrant(() => ({})),
    false,
  );
});

test("a Sandcastle that refuses the machServices probe supports the grant", () => {
  assert.equal(
    sandcastleSupportsGrant(() => {
      throw new Error(
        'seatbelt(): machServices.lookup has an invalid Mach service name "*".',
      );
    }),
    true,
  );
});

test("a failure that is not the option's own refusal does not count as support", () => {
  assert.equal(
    sandcastleSupportsGrant(() => {
      throw new Error("Seatbelt unavailable");
    }),
    false,
  );
});

test("the installed Sandcastle 0.18.0 has the grant, so an allowlisted review runs", () =>
  withBrowserRunner({ installedSandcastle: true }, async (harness) => {
    assert.equal((await harness.review()).result, "reviewed");
  }));
