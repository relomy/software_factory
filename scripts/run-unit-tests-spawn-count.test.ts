import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "./test-support/child-env.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

// The runner's spawn counting (docs/TESTING.md#unit-runner); the report itself is
// proved in spawn-report.test.ts and the counter in spawn-counter.test.ts.
const runner = new URL("./run-unit-tests.mjs", import.meta.url);

function runRunner(
  files: string[],
  {
    env = process.env,
    dropNodeOptions = false,
  }: { env?: NodeJS.ProcessEnv; dropNodeOptions?: boolean } = {},
) {
  return spawnSync(process.execPath, [fileURLToPath(runner), ...files], {
    env: childEnv(env, { dropNodeOptions }),
    encoding: "utf8",
    timeout: 60_000,
  });
}

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a run prints one total of the processes the test files started", (t) => {
  const root = scratch(t);
  const spawner = join(root, "spawner.test.mjs");
  writeFileSync(
    spawner,
    `import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("starts two processes, one of them a node that starts one more", () => {
  spawnSync(process.execPath, ["-e", "require('node:child_process').spawnSync(process.execPath, ['-e', '0'])"]);
  spawnSync(process.execPath, ["-e", "0"]);
});
`,
  );
  const quiet = join(root, "quiet.test.mjs");
  writeFileSync(
    quiet,
    'import { test } from "node:test";\ntest("passes", () => {});\n',
  );
  const result = runRunner([spawner, quiet]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\nspawns: 3 from 2 files\n$/u, result.stdout);
});

test("FACTORY_SPAWN_PART labels the total line, and an invalid value exits 2 before any test runs", (t) => {
  const root = scratch(t);
  const quiet = join(root, "quiet.test.mjs");
  writeFileSync(
    quiet,
    'import { test } from "node:test";\ntest("passes", () => {});\n',
  );
  const half = runRunner([quiet], {
    env: { ...process.env, FACTORY_SPAWN_PART: "1 of 2" },
  });
  assert.equal(half.status, 0, half.stderr + half.stdout);
  assert.match(half.stdout, /^spawns \(part 1 of 2\): 0 from 1 files$/mu);
  assert.doesNotMatch(half.stdout, /^spawns: /mu);
  for (const value of ["3 of 2", "0 of 2", "1 of 0", "1/2", "x"]) {
    const bad = runRunner([quiet], {
      env: { ...process.env, FACTORY_SPAWN_PART: value },
    });
    assert.equal(bad.status, 2, value);
    assert.match(bad.stderr, /FACTORY_SPAWN_PART must be/u, value);
    assert.equal(bad.stdout, "", value);
  }
});

test("a test file does not inherit the part label or the counts file of the run", (t) => {
  const root = scratch(t);
  const probe = join(root, "env.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { test } from "node:test";
test("the run's own settings are not passed on", () => {
  assert.equal(process.env.FACTORY_SPAWN_PART, undefined);
  assert.equal(process.env.FACTORY_SPAWN_COUNTS_FILE, undefined);
});
`,
  );
  const result = runRunner([probe], {
    env: {
      ...process.env,
      FACTORY_SPAWN_PART: "1 of 2",
      FACTORY_SPAWN_COUNTS_FILE: join(root, "counts.json"),
    },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("--no-spawn-count runs without the counter and prints no report", (t) => {
  const root = scratch(t);
  const probe = join(root, "off.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { test } from "node:test";
test("the counter is not loaded", () => {
  assert.ok(!process.env.NODE_OPTIONS.includes("spawn-count"), process.env.NODE_OPTIONS);
  assert.equal(process.env.FACTORY_SPAWN_COUNT_DIR, undefined);
});
`,
  );
  const result = runRunner(["--no-spawn-count", probe], {
    dropNodeOptions: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(!result.stdout.includes("spawns:"), result.stdout);
});

test("a run records under its isolated root and a nested run counts on its own", (t) => {
  const root = scratch(t);
  const probe = join(root, "where.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
test("records inside the isolated root", () => {
  assert.equal(process.env.FACTORY_SPAWN_COUNT_DIR, join(dirname(process.env.TMPDIR), "spawn-counts"));
  assert.ok(process.env.FACTORY_SPAWN_COUNT_FILE.endsWith("where.test.mjs"));
});
`,
  );
  // A runner started by a counted test file must not inherit that file's name or directory.
  const outer = {
    ...process.env,
    FACTORY_SPAWN_COUNT_DIR: "/nonexistent/outer",
    FACTORY_SPAWN_COUNT_FILE: "outer.test.ts",
  };
  const result = runRunner([probe], { env: outer });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

// A repository holding the given files, committed, so its tree is clean; the unit
// runner started there reads that tree, not the factory checkout's.
function committedRepo(root: string, files: Record<string, string>): string {
  const repo = createScratchRepo(join(root, "repo"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repo, name), content);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "fixture");
  return repo;
}

// Runs runUnitTests(files, options) in `cwd`.
function runIn(cwd: string, files: string[], options: string) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests(process.argv.slice(1), ${options});`,
      ...files,
    ],
    { cwd, env: childEnv(), encoding: "utf8", timeout: 60_000 },
  );
}

const oneSpawn = `import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("starts one process", () => { spawnSync(process.execPath, ["-e", "0"]); });
`;

test("the runner writes the per-file counts to a file and keeps a copy of the records", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "spawner.test.mjs": oneSpawn });
  const countsPath = join(root, "counts.json");
  const logDir = join(root, "records");
  const file = "spawner.test.mjs";
  const result = runIn(
    repo,
    [file],
    `{
         spawnCountsPath: ${JSON.stringify(countsPath)},
         spawnLogDir: ${JSON.stringify(logDir)},
       }`,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(countsPath, "utf8")), { [file]: 1 });
  assert.equal(
    readFileSync(join(logDir, encodeURIComponent(file)), "utf8"),
    "spawnSync\tnode\n",
  );
  assert.match(result.stdout, /^spawns: 1 from 1 files$/mu);
});

test("a counts file that cannot be written does not fail a passing run", (t) => {
  const root = scratch(t);
  const quiet = join(root, "quiet.test.mjs");
  writeFileSync(
    quiet,
    'import { test } from "node:test";\ntest("passes", () => {});\n',
  );
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "a file where a directory is needed");
  const result = runWithOptions(
    quiet,
    `{ spawnCountsPath: ${JSON.stringify(join(blocker, "out.json"))} }`,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /^spawn counts not written: .+$/mu);
});

// Counting and reporting never decide the result: a passing suite stays passing
// when the report cannot be built.
function runWithOptions(file: string, options: string) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests(process.argv.slice(1), ${options});`,
      file,
    ],
    { env: childEnv(), encoding: "utf8", timeout: 60_000 },
  );
}

test("a test file that is gone when the report is built does not fail a passing run", (t) => {
  const root = scratch(t);
  const vanishing = join(root, "vanishing.test.mjs");
  writeFileSync(
    vanishing,
    `import { rmSync } from "node:fs";
import { test } from "node:test";
test("passes, then removes its own file", () => { rmSync(new URL(import.meta.url)); });
`,
  );
  const result = runWithOptions(vanishing, "{}");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(
    result.stderr,
    /^spawn report: cannot resolve .*vanishing\.test\.mjs: .+\n/mu,
  );
});

test("a copy of the records that cannot be written does not fail a passing run", (t) => {
  const root = scratch(t);
  const quiet = join(root, "quiet.test.mjs");
  writeFileSync(
    quiet,
    'import { test } from "node:test";\ntest("passes", () => {});\n',
  );
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "a file where a directory is needed");
  const result = runWithOptions(
    quiet,
    `{ spawnLogDir: ${JSON.stringify(join(blocker, "records"))} }`,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stderr, /^spawn records not copied: .+\n$/mu);
});

test("an unknown flag fails at once, naming it, before any test runs", (t) => {
  const root = scratch(t);
  const marker = join(root, "ran");
  const probe = join(root, "marker.test.mjs");
  writeFileSync(
    probe,
    `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("leaves a marker", () => { writeFileSync(${JSON.stringify(marker)}, "ran"); });
`,
  );
  const result = runRunner(["--no-spawn-cont", probe]);
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /unknown option --no-spawn-cont/iu);
  assert.ok(!existsSync(marker), "a test ran");
});
