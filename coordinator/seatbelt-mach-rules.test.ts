// Real Sandcastle 0.18.0 and Seatbelt, no model and no browser: what the factory's native `machServices` grant allows and
// what stays denied. Skipped off macOS, where Seatbelt is unusable.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  machResults,
  machSeatbeltSkipReason,
  withSeatbeltSandbox,
} from "./seatbelt-mach-fixtures.ts";

// bootstrap_look_up and bootstrap_check_in return codes.
const OK = 0;
const DENIED = 1100;

// The grant the review runner passes (`browser-review-grant.test.ts` holds it to that).
const CHROMIUM_GRANT = {
  register: ["org.chromium.Chromium.MachPortRendezvousServer.*"],
  lookup: ["org.chromium.Chromium.MachPortRendezvousServer.*"],
};

const rendezvous = `check_in:org.chromium.Chromium.MachPortRendezvousServer.${process.pid}`;
const unrelated = [
  // Registration outside the prefix, including a sibling that only shares its start.
  `check_in:org.chromium.Chromium.Unrelated.${process.pid}`,
  `check_in:org.factory.unrelated.${process.pid}`,
  // Existing host services the base profile does not allow. The first is a system daemon, so it answers on a
  // headless CI runner too; the others exist only in a GUI login session.
  "lookup:com.apple.system.opendirectoryd.api",
  "lookup:com.apple.pasteboard.1",
  "lookup:com.apple.coreservices.launchservicesd",
];

test(
  "the Chromium rendezvous prefix grants only that service-name prefix",
  { skip: machSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    // Positive control: only probes that answer outside the sandbox count, so a denial inside means something.
    // Registrations and the system daemon must answer everywhere; GUI-session services drop out on a headless host.
    const host = machResults(unrelated);
    const answering = unrelated.filter((probe) => host[probe] === OK);
    for (const probe of unrelated.slice(0, 3))
      assert.equal(host[probe], OK, probe);

    await withSeatbeltSandbox(
      { machServices: CHROMIUM_GRANT },
      async (sandbox) => {
        const inside = await sandbox.mach([rendezvous, ...answering]);
        assert.equal(inside[rendezvous], OK);
        for (const probe of answering)
          assert.equal(inside[probe], DENIED, probe);
      },
    );
  },
);

test(
  "without the prefix the same sandbox cannot register the rendezvous name",
  { skip: machSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    await withSeatbeltSandbox({}, async (sandbox) => {
      const inside = await sandbox.mach([rendezvous]);
      assert.equal(inside[rendezvous], DENIED);
    });
  },
);

// Sandcastle itself accepts a wide name such as `com.apple.*`; the factory's own check of the grant is what keeps
// it out. Here the real 0.18.0 profile shows what a wide grant would open, so the check is not a formality.
test(
  "Sandcastle alone would open a vendor namespace, which is why the factory checks the grant first",
  { skip: machSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    const host = machResults(["lookup:com.apple.system.opendirectoryd.api"]);
    assert.equal(host["lookup:com.apple.system.opendirectoryd.api"], OK);
    await withSeatbeltSandbox(
      { machServices: { lookup: ["com.apple.*"] } },
      async (sandbox) => {
        const inside = await sandbox.mach([
          "lookup:com.apple.system.opendirectoryd.api",
        ]);
        assert.equal(inside["lookup:com.apple.system.opendirectoryd.api"], OK);
      },
    );
  },
);
