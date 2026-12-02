import { test } from "node:test";
import assert from "node:assert/strict";
import { budgetMilliseconds, strykerConfiguration } from "./mutation.mjs";

test("Stryker configuration pins policy, timeouts and escapes glob metacharacters", () => {
  const configuration = strykerConfiguration({
    files: ["scripts/a*b?[c]{d}(e).mjs", "scripts/plain.mjs"],
    concurrency: 3,
    reportPath: "/r/mutations.json",
    tempDirectory: "/t/stryker",
  });
  assert.deepEqual(configuration, {
    mutate: ["scripts/a[*]b[?][[]c[]][{]d[}][(]e[)].mjs", "scripts/plain.mjs"],
    testRunner: "native-node",
    coverageAnalysis: "perTest",
    concurrency: 3,
    inPlace: true,
    disableTypeChecks: false,
    timeoutMS: 5000,
    timeoutFactor: 1.5,
    dryRunTimeoutMinutes: 10,
    reporters: ["clear-text", "progress-append-only", "json"],
    jsonReporter: { fileName: "/r/mutations.json" },
    thresholds: { high: 80, low: 80, break: 0 },
    tempDirName: "/t/stryker",
    cleanTempDir: "always",
  });
});

test("Stryker configuration does not prepend @ts-nocheck to sandbox sources", () => {
  // inPlace rewrites the snapshot that test-portability lints; the default
  // disableTypeChecks header trips typescript(ban-ts-comment) in that fixture.
  const configuration = strykerConfiguration({
    files: ["scripts/ratchet.ts"],
    concurrency: 1,
    reportPath: "/r/mutations.json",
    tempDirectory: "/t/stryker",
  });
  assert.equal(configuration.disableTypeChecks, false);
});

test("the runtime budget defaults to thirty minutes and rejects unusable values", () => {
  assert.equal(budgetMilliseconds(), 1_800_000);
  assert.equal(budgetMilliseconds("45"), 2_700_000);
  assert.equal(budgetMilliseconds(1), 60_000);
  assert.equal(budgetMilliseconds(360), 21_600_000);
  for (const value of ["0", "361", "-5", "1.5", "abc", "", null])
    assert.throws(
      () => budgetMilliseconds(value),
      /--budget-minutes/,
      String(value)
    );
});
