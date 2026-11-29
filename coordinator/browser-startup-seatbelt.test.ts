// Real Chromium under real Seatbelt: it starts only with the rendezvous rule, and the failure without it surfaces as
// the primary error. Skipped without macOS, the patched Sandcastle and the provisioned browser tooling.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { grantBrowser } from "./browser-grant.ts";
import { browserSkipReason, hostTools } from "./browser-seatbelt-fixtures.ts";
import { probeBrowserStartup } from "./browser-startup.ts";
import { withSeatbeltSandbox } from "./seatbelt-mach-fixtures.ts";

test(
  "headless Chromium renders and screenshots in a sandbox with the grant",
  { skip: browserSkipReason(), timeout: 80_000 },
  () => {
    const tools = hostTools();
    return withSeatbeltSandbox(grantBrowser({}, tools), async (sandbox) => {
      assert.deepEqual(
        await probeBrowserStartup(sandbox, tools, { timeoutMs: 60_000 }),
        { ready: true }
      );
    });
  }
);

test(
  "with the tooling but no Mach grant, the primary Chromium startup error surfaces, bounded",
  { skip: browserSkipReason(), timeout: 80_000 },
  () => {
    const tools = hostTools();
    const { machServicePrefixes: _, ...ungranted } = grantBrowser({}, tools);
    return withSeatbeltSandbox(ungranted, async (sandbox) => {
      const startup = await probeBrowserStartup(sandbox, tools, {
        timeoutMs: 60_000,
      });
      assert.ok(!startup.ready);
      assert.match(
        startup.error,
        /bootstrap_check_in org\.chromium\.Chromium\.MachPortRendezvousServer\.\d+: Permission denied \(1100\)/u
      );
      assert.ok(startup.error.length <= 1201, String(startup.error.length));
      assert.ok(startup.output.length > startup.error.length);
    });
  }
);
