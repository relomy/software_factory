import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hangBounds } from "./hang-bounds.ts";
import {
  budgetMilliseconds,
  command as rawCommand,
  remainingMilliseconds,
  strykerConfiguration,
  workerCount,
} from "./mutation.ts";
import { directory } from "./test-support/mutation-repository.ts";

// A mutant that hangs the code under test must fail an assertion here; see
// hang-bounds.ts for the tight mutation-run bounds and the ordinary-run ones.
const { bounded, quick, commandDeadline } = hangBounds();
const command = bounded(rawCommand);

test(
  "command logs output, keeps only the last megabyte and resolves on success",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    await command(
      process.execPath,
      ["-e", "console.log('hello'); console.error('warn')"],
      dir,
      commandDeadline,
      log,
    );
    const text = readFileSync(log, "utf8");
    assert.ok(text.includes("hello") && text.includes("warn"));
    await command(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(1_200_000) + 'END')"],
      dir,
      commandDeadline,
      log,
    );
    const big = readFileSync(log, "utf8");
    assert.equal(big.length, 1_000_000);
    assert.ok(big.endsWith("END"));
  },
);

test(
  "command reports a failing exit and a missing program",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    await assert.rejects(
      command(
        process.execPath,
        ["-e", "process.exit(3)"],
        dir,
        commandDeadline,
        log,
      ),
      (error: Error) =>
        /failed \(3\); see /.test(error.message) && error.message.includes(log),
    );
    await assert.rejects(
      command(
        process.execPath,
        ["-e", "process.kill(process.pid, 'SIGKILL')"],
        dir,
        commandDeadline,
        log,
      ),
      /failed \(SIGKILL\)/,
    );
    await assert.rejects(
      command("definitely-not-a-program-xyz", [], dir, commandDeadline, log),
      /ENOENT/,
    );
  },
);

test(
  "command kills the process group at its deadline and on termination signals",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    const sleeper = ["-e", "setTimeout(() => {}, 3000)"];
    await assert.rejects(
      command(process.execPath, sleeper, dir, 200, log),
      /exceeded runtime budget/,
    );
    const before = {
      term: process.listenerCount("SIGTERM"),
      int: process.listenerCount("SIGINT"),
    };
    for (const name of ["SIGTERM", "SIGINT"] as const) {
      const running = command(process.execPath, sleeper, dir, 60_000, log);
      // oxlint-disable-next-line no-await-in-loop -- each signal needs its own running command.
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(
        process.listenerCount(name),
        name === "SIGTERM" ? before.term + 1 : before.int + 1,
      );
      const handlers = process.listeners(name);
      handlers.at(-1)!(name);
      // oxlint-disable-next-line no-await-in-loop -- see above.
      await assert.rejects(running, /exceeded runtime budget/);
    }
    assert.equal(process.listenerCount("SIGTERM"), before.term);
    assert.equal(process.listenerCount("SIGINT"), before.int);
  },
);

test("remaining budget counts down and throws once spent", () => {
  assert.equal(remainingMilliseconds(60_000, 1_000, 11_000), 50_000);
  assert.throws(
    () => remainingMilliseconds(60_000, 0, 60_000),
    /1-minute runtime budget/,
  );
  assert.throws(
    () => remainingMilliseconds(120_000, 0, 130_000),
    /2-minute runtime budget/,
  );
  assert.ok(remainingMilliseconds(60_000, Date.now()) > 50_000);
});

test("worker count is half the cores, between one and four", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 8, 9, 12, 64].map(workerCount),
    [1, 1, 1, 2, 4, 4, 4, 4],
  );
});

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
      String(value),
    );
});
