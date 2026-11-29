// Real Sandcastle and Seatbelt, no model and no browser: what the patched `machServicePrefixes` option grants and
// what stays denied. Skipped off macOS, where Seatbelt is unusable, and in a checkout whose Sandcastle is unpatched
// (`npm ci --ignore-scripts`).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { CHROMIUM_RENDEZVOUS_PREFIX } from "./browser-grant.ts";
import {
  machResults,
  patchedSeatbeltSkipReason,
  unpatchedSkipReason,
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
  // Existing host services the base profile does not allow. The first is a system daemon, so it answers on a
  // headless CI runner too; the others exist only in a GUI login session.
  "lookup:com.apple.system.opendirectoryd.api",
  "lookup:com.apple.pasteboard.1",
  "lookup:com.apple.coreservices.launchservicesd",
];

test(
  "the Chromium rendezvous prefix grants only that service-name prefix",
  { skip: patchedSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    // Positive control: only probes that answer outside the sandbox count, so a denial inside means something.
    // Registrations and the system daemon must answer everywhere; GUI-session services drop out on a headless host.
    const host = machResults(unrelated);
    const answering = unrelated.filter((probe) => host[probe] === OK);
    for (const probe of unrelated.slice(0, 3))
      assert.equal(host[probe], OK, probe);

    await withSeatbeltSandbox(
      { machServicePrefixes: [CHROMIUM_RENDEZVOUS_PREFIX] },
      async (sandbox) => {
        const inside = await sandbox.mach([rendezvous, ...answering]);
        assert.equal(inside[rendezvous], OK);
        for (const probe of answering)
          assert.equal(inside[probe], DENIED, probe);
      }
    );
  }
);

test(
  "without the prefix the same sandbox cannot register the rendezvous name",
  { skip: patchedSeatbeltSkipReason(), timeout: 80_000 },
  async () => {
    await withSeatbeltSandbox({}, async (sandbox) => {
      const inside = await sandbox.mach([rendezvous]);
      assert.equal(inside[rendezvous], DENIED);
    });
  }
);

// Anything but a whole service namespace would grant more than a name-scoped Mach rule: an empty or short prefix
// matches unrelated services, and text that closes the quoted string would be profile source.
const TOO_WIDE: unknown[] = [
  "",
  "com.",
  "com.apple.",
  "org.chromium.Chromium",
  'org.chromium.Chromium."))(allow default)(deny file-write* (literal "/x',
  "org.chromium.Chromium. ",
  ".org.chromium.Chromium.",
  "org..chromium.Chromium.",
  ["org.chromium.Chromium."],
];

test(
  "the option expresses nothing wider than a service namespace of at least three labels",
  { skip: unpatchedSkipReason() },
  () => {
    for (const prefix of TOO_WIDE)
      assert.throws(
        () => seatbelt({ machServicePrefixes: [prefix as string] }),
        { name: "TypeError", message: /machServicePrefixes/u },
        JSON.stringify(prefix)
      );
  }
);
