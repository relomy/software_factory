// Real Chromium under real Seatbelt: without the rendezvous rule the failure surfaces as the primary error. The runner
// always grants, so this reaches the startup probe and the grant through the runner module's exports. Skipped without
// macOS, the patched Sandcastle and the provisioned browser tooling.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { grantBrowser, probeBrowserStartup } from "./browser-review-runner.ts";
import { browserSkipReason, hostTools } from "./browser-seatbelt-fixtures.ts";
import { withSeatbeltSandbox } from "./seatbelt-mach-fixtures.ts";

test(
  "with the tooling but no Mach grant, the primary Chromium startup error surfaces, bounded",
  { skip: browserSkipReason(), timeout: 80_000 },
  () => {
    const tools = hostTools();
    const { machServices: _, ...ungranted } = grantBrowser({}, tools);
    return withSeatbeltSandbox(ungranted, async (sandbox) => {
      const startup = await probeBrowserStartup(sandbox, tools, {
        timeoutMs: 60_000,
      });
      assert.ok(!startup.ready);
      assert.match(
        startup.error,
        /bootstrap_check_in org\.chromium\.Chromium\.MachPortRendezvousServer\.\d+: Permission denied \(1100\)/u,
      );
      assert.ok(startup.error.length <= 1201, String(startup.error.length));
      assert.ok(startup.output.length > startup.error.length);
    });
  },
);
