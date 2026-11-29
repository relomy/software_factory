// Real Sandcastle and Seatbelt, no model and no browser: what the patched `extraProfileRules` option grants and
// what stays denied. Skipped off macOS, where Seatbelt is unusable, and in a checkout whose Sandcastle is unpatched
// (`npm ci --ignore-scripts`).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CHROMIUM_RENDEZVOUS_RULE } from "./browser-grant.ts";
import {
  machResults,
  patchedSeatbeltSkipReason,
  withSeatbeltSandbox,
} from "./seatbelt-mach-fixtures.ts";

// bootstrap_look_up and bootstrap_check_in return codes.
const OK = 0;
const DENIED = 1100;

const rendezvous = `check_in:org.chromium.Chromium.MachPortRendezvousServer.${process.pid}`;
const unrelated = [
  // Registration outside the prefix, including a sibling that only shares its start.
  `check_in:org.chromium.Chromium.Unrelated.${process.pid}`,
  `check_in:org.factory.unrelated.${process.pid}`,
  // Existing host services the base profile does not allow.
  "lookup:com.apple.pasteboard.1",
  "lookup:com.apple.coreservices.launchservicesd",
];

test(
  "the Chromium rendezvous rule grants only that service-name prefix",
  { skip: patchedSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    // Positive control: outside the sandbox the unrelated services answer, so a denial inside means something.
    const host = machResults(unrelated);
    for (const probe of unrelated) assert.equal(host[probe], OK, probe);

    await withSeatbeltSandbox(
      { extraProfileRules: [CHROMIUM_RENDEZVOUS_RULE] },
      async (sandbox) => {
        const inside = await sandbox.mach([rendezvous, ...unrelated]);
        assert.equal(inside[rendezvous], OK);
        for (const probe of unrelated)
          assert.equal(inside[probe], DENIED, probe);
      }
    );
  }
);

test(
  "without the rule the same sandbox cannot register the rendezvous name",
  { skip: patchedSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    await withSeatbeltSandbox({}, async (sandbox) => {
      const inside = await sandbox.mach([rendezvous]);
      assert.equal(inside[rendezvous], DENIED);
    });
  }
);
