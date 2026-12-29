import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { isRecord, readJson } from "./test-support/json-reader.ts";

test("native runner stops a mutant at the first failing covering test file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mutation-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const body = (assertion: string) =>
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("t", () => { ${assertion} });\n`;
  const alive = 'assert.ok(!process.env.__STRYKER_ACTIVE_MUTANT__, "killed");';
  writeFileSync(join(root, "scripts/a.test.ts"), body(alive));
  writeFileSync(join(root, "scripts/b.test.mjs"), body(alive));
  writeFileSync(join(root, "scripts/c.test.mjs"), body("assert.ok(true);"));
  const { NativeNodeRunner } = await import("./mutation-node-runner.ts");
  let spawned = 0;
  const runner = new NativeNodeRunner({
    root,
    spawnProcess: (...args: Parameters<typeof spawn>) => {
      spawned++;
      return spawn(...args);
    },
  });
  await runner.init();
  const dry = await runner.dryRun();
  assert.equal(dry.status, "complete", JSON.stringify(dry));
  assert.equal(dry.tests.length, 3);
  const all = dry.tests.map((item: { fileName: string }) => item.fileName);
  all.forEach((file: string, index: number) =>
    runner.durations!.set(file, index),
  );
  all.sort();
  runner.durations!.set(all[0]!, 0);
  runner.durations!.set(all[1]!, 1);
  runner.durations!.set(all[2]!, 2);
  spawned = 0;
  const result = await runner.mutantRun({
    activeMutant: { id: "1" },
    testFilter: all,
  });
  assert.equal(result.status, "killed", JSON.stringify(result));
  assert.equal(spawned, 1);
  const survived = await runner.mutantRun({
    activeMutant: { id: "1" },
    testFilter: all.filter((file: string) => file.endsWith("c.test.mjs")),
  });
  assert.equal(survived.status, "survived", JSON.stringify(survived));
});

function sleepingFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mutation-orphan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const pidFile = join(root, "pid");
  writeFileSync(
    join(root, "scripts/sleep.test.mjs"),
    `import { test } from "node:test";\nimport { writeFileSync } from "node:fs";\ntest("sleep", async () => { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise((done) => setTimeout(done, 60000)); });\n`,
  );
  return { root, pidFile };
}

async function until(condition: () => boolean, milliseconds: number) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- polling for an external process.
    if (condition()) return true;
    // oxlint-disable-next-line no-await-in-loop -- polling for an external process.
    await new Promise((done) => setTimeout(done, 50));
  }
  return condition();
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  "disposing the native runner kills its running test processes",
  { timeout: 30_000 },
  async (t) => {
    const { root, pidFile } = sleepingFixture(t);
    const { NativeNodeRunner } = await import("./mutation-node-runner.ts");
    const runner = new NativeNodeRunner({ root, spawnProcess: spawn });
    await runner.init();
    const running = runner.dryRun();
    assert.equal(await until(() => existsSync(pidFile), 10_000), true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(alive(pid), true);
    await runner.dispose();
    assert.equal(
      await until(() => !alive(pid), 5000),
      true,
      "test process survived dispose",
    );
    assert.equal((await running).status, "error");
  },
);

test(
  "native test processes exit when a SIGKILLed runner cannot clean up",
  { timeout: 30_000 },
  async (t) => {
    const { root, pidFile } = sleepingFixture(t);
    const host = join(root, "host.mjs");
    const runnerUrl = new URL("./mutation-node-runner.ts", import.meta.url)
      .href;
    writeFileSync(
      host,
      `import { spawn } from "node:child_process";\nimport { NativeNodeRunner } from ${JSON.stringify(runnerUrl)};\nconst runner = new NativeNodeRunner({ root: ${JSON.stringify(root)}, spawnProcess: spawn });\nawait runner.init();\nrunner.dryRun();\n`,
    );
    const child = spawn(process.execPath, [host], { stdio: "ignore" });
    t.after(() => child.kill("SIGKILL"));
    assert.equal(await until(() => existsSync(pidFile), 10_000), true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(alive(pid), true);
    child.kill("SIGKILL");
    assert.equal(
      await until(() => !alive(pid), 8000),
      true,
      "orphaned test process survived",
    );
  },
);

// The writer-key guard rejects /tmp, so the tests must not inherit a HOME or
// TMPDIR from there: each run gets its own, as the unit runner does (#732).
test("native runner gives each run its own HOME, TMPDIR and git identity, and removes them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mutation-runner-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const seen = join(root, "seen.json");
  writeFileSync(
    join(root, "scripts/env.test.mjs"),
    [
      'import { test } from "node:test";',
      'import { execFileSync } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { tmpdir } from "node:os";',
      'test("env", () => {',
      '  const email = execFileSync("git", ["config", "--global", "user.email"], { encoding: "utf8" }).trim();',
      "  const { HOME: home, GIT_CONFIG_GLOBAL: gitConfig } = process.env;",
      "  const exist = existsSync(home) && existsSync(tmpdir());",
      `  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ home, temporary: tmpdir(), gitConfig, email, exist }));`,
      "});",
    ].join("\n"),
  );
  const { NativeNodeRunner } = await import("./mutation-node-runner.ts");
  const runner = new NativeNodeRunner({ root, spawnProcess: spawn });
  await runner.init();
  const dry = await runner.dryRun();
  assert.equal(dry.status, "complete", JSON.stringify(dry));
  const record = readJson(readFileSync(seen, "utf8"));
  assert.ok(isRecord(record));
  const { home, temporary, gitConfig, email, exist } = record;
  assert.ok(typeof home === "string" && typeof temporary === "string");
  assert.ok(typeof gitConfig === "string");
  assert.equal(exist, true);
  assert.notEqual(home, process.env.HOME);
  assert.notEqual(temporary, tmpdir());
  assert.equal(dirname(home), dirname(temporary));
  assert.equal(dirname(gitConfig), dirname(home));
  assert.equal(email, "unit-tests@example.invalid");
  assert.equal(existsSync(dirname(home)), false);
});

test("native runner names the test files that left no coverage record", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mutation-runner-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  writeFileSync(
    join(root, "scripts/silent.test.mjs"),
    'import { test } from "node:test";\ntest("t", () => { process.removeAllListeners("exit"); });\n',
  );
  const { NativeNodeRunner } = await import("./mutation-node-runner.ts");
  const runner = new NativeNodeRunner({ root, spawnProcess: spawn });
  await runner.init();
  const dry = await runner.dryRun();
  assert.ok(dry.status === "error", JSON.stringify(dry));
  assert.match(dry.errorMessage, /coverage records.*silent\.test\.mjs/);
});

// A full run starts enough processes for a process ID to come round again, so a
// record named for the ID alone replaced an earlier worker's (#732).
test("a coverage record never replaces one left under the same process ID", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mutation-preload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = join(root, "coverage");
  mkdirSync(storage);
  const script = join(root, "reused.mjs");
  writeFileSync(
    script,
    'import { writeFileSync } from "node:fs";\nwriteFileSync(`${process.env.MUTATION_COVERAGE_DIRECTORY}/${process.pid}.json`, "earlier");\n',
  );
  const run = spawnSync(
    process.execPath,
    [
      `--import=${new URL("./mutation-node-preload.ts", import.meta.url).href}`,
      script,
    ],
    {
      env: {
        ...process.env,
        MUTATION_COVERAGE_DIRECTORY: storage,
        NODE_TEST_CONTEXT: "child",
      },
      encoding: "utf8",
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const records = readdirSync(storage).map((name) =>
    readFileSync(join(storage, name), "utf8"),
  );
  assert.equal(records.length, 2, records.join("\n"));
  assert.ok(records.includes("earlier"));
});

// A native test process that prints the given reporter lines and writes the given coverage records, as the reporter
// (`mutation-node-reporter.ts`) and the preload (`mutation-node-preload.ts`) do, so the runner reads what they write.
async function runReading({
  lines,
  records,
}: {
  lines: unknown[];
  records: unknown[];
}) {
  const script = `
    const { writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    for (const line of ${JSON.stringify(lines)}) console.log(typeof line === "string" ? line : JSON.stringify(line));
    ${JSON.stringify(records)}.forEach((record, index) =>
      writeFileSync(join(process.env.MUTATION_COVERAGE_DIRECTORY, index + ".json"), JSON.stringify(record)));
  `;
  const { NativeNodeRunner } = await import("./mutation-node-runner.ts");
  const runner = new NativeNodeRunner({
    root: process.cwd(),
    spawnProcess: (_command, _args, options) =>
      spawn(process.execPath, ["-e", script], options),
  });
  return runner.run(["a.test.ts"]);
}

const counts = { tests: 1, passed: 1, failed: 0, cancelled: 0 };
const summaries = [
  { counts, duration_ms: 5 },
  { file: "a.test.ts", counts, duration_ms: 5 },
];

test("native runner reads the reporter's summaries and the coverage record of each test file", async () => {
  const result = await runReading({
    lines: summaries,
    records: [{ file: "a.test.ts", coverage: { "1": 2 } }],
  });
  assert.equal(result.status, "complete", JSON.stringify(result));
});

for (const [name, line] of [
  ["a summary that is text", '"done"'],
  ["a summary that is a list", "[]"],
  ["a summary with no counts", { duration_ms: 5 }],
  ["a summary with no duration", { counts }],
  [
    "a summary with a count that is not a number",
    { counts: { ...counts, tests: "1" }, duration_ms: 5 },
  ],
  ["a summary whose file is not text", { file: 3, counts, duration_ms: 5 }],
] as const)
  test(`native runner ends in an error on ${name}`, async () => {
    const result = await runReading({
      lines: [line, ...summaries],
      records: [{ file: "a.test.ts", coverage: { "1": 2 } }],
    });
    assert.equal(result.status, "error", JSON.stringify(result));
    assert.match(
      result.errorMessage,
      /Native test reporter wrote an unrecognized summary/u,
    );
  });

for (const [name, record] of [
  ["a coverage record that is a list", []],
  ["a coverage record with no file", { coverage: { "1": 2 } }],
  ["a coverage record with no coverage", { file: "a.test.ts" }],
  [
    "a coverage record whose hits are not numbers",
    { file: "a.test.ts", coverage: { "1": "2" } },
  ],
  [
    "a coverage record whose coverage is a list",
    { file: "a.test.ts", coverage: [] },
  ],
  [
    "a coverage record for a file that did not run",
    { file: "b.test.ts", coverage: { "1": 2 } },
  ],
] as const)
  test(`native runner skips ${name}, so the file has no coverage record`, async () => {
    const result = await runReading({ lines: summaries, records: [record] });
    assert.equal(result.status, "error", JSON.stringify(result));
    assert.match(
      result.errorMessage,
      /Missing native test-file coverage records: a\.test\.ts/u,
    );
  });
