// The factory-side narrowness of the Mach grant (ADR 0014): Sandcastle's own check refuses profile text but accepts
// `com.apple.*`, so a name outside one narrow dot-terminated namespace must be refused before it reaches Sandcastle.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CHROMIUM_RENDEZVOUS_PREFIX,
  grantBrowser,
  machServiceGrant,
} from "./browser-grant.ts";

const TOO_WIDE: unknown[] = [
  "",
  "com.",
  "com.apple.",
  "org.chromium.",
  "org.chromium.Chromium",
  'org.chromium.Chromium."))(allow default)(deny file-write* (literal "/x',
  "org.chromium.Chromium. ",
  ".org.chromium.Chromium.",
  "org..chromium.Chromium.",
  "org.chromium.Chromium.*",
  ["org.chromium.Chromium."],
];

test("a grant wider than a three-label namespace is rejected before it reaches Sandcastle", () => {
  for (const prefix of TOO_WIDE)
    assert.throws(
      () => machServiceGrant(prefix),
      { name: "TypeError", message: /three labels/u },
      JSON.stringify(prefix),
    );
});

test("the Chromium rendezvous prefix passes the check and becomes one register and one lookup prefix", () => {
  assert.deepEqual(machServiceGrant(CHROMIUM_RENDEZVOUS_PREFIX), {
    register: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
    lookup: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
  });
});

test("the browser grant sets machServices and not the retired machServicePrefixes", () => {
  const granted = grantBrowser({}, {
    directory: "/tools",
    browsersPath: "/tools/browsers",
  } as never);
  assert.deepEqual(granted.machServices, {
    register: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
    lookup: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
  });
  assert.equal("machServicePrefixes" in granted, false);
});
