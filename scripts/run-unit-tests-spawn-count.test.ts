import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

// The runner's spawn counting (docs/TESTING.md#unit-runner); the report itself is
// proved in spawn-report.test.ts and the counter in spawn-counter.test.ts.
const runner = new URL("./run-unit-tests.mjs", import.meta.url);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A copy of the environment without the outer runner's test context.
function childEnv(
  env: NodeJS.ProcessEnv = process.env,
  { dropNodeOptions = false }: { dropNodeOptions?: boolean } = {},
): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.NODE_TEST_CONTEXT;
  if (dropNodeOptions) delete copy.NODE_OPTIONS;
  return copy;
}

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

test("a run reports the processes each test file started, against an allowance", (t) => {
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
  // A dirty fixture repository, so the check cannot fail this run whatever
  // state the factory checkout is in.
  const repo = committedRepo(root, { "keep.txt": "keep" });
  writeFileSync(join(repo, "uncommitted.txt"), "not committed\n");
  const result = runIn(repo, [spawner, quiet], "{}");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const name = relative(realpathSync(repo), realpathSync(spawner));
  assert.match(
    result.stdout,
    new RegExp(
      `\\nspawns: 3 from 2 files · allowance 0 · over 0 · under 0 · no entry 1\\nno allowance entry:\\n  ${escapeRegExp(name)} 3\\n$`,
    ),
    result.stdout,
  );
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

test("the runner can write the spawn allowance from a run and keep a copy of the records", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "spawner.test.mjs": oneSpawn });
  const allowancePath = join(root, "allowance.json");
  const logDir = join(root, "records");
  const file = "spawner.test.mjs";
  const result = runIn(
    repo,
    [file],
    `{
         updateSpawnAllowance: true,
         spawnAllowancePath: ${JSON.stringify(allowancePath)},
         spawnLogDir: ${JSON.stringify(logDir)},
       }`,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(allowancePath, "utf8")), {
    [file]: 1,
  });
  assert.equal(
    readFileSync(join(logDir, encodeURIComponent(file)), "utf8"),
    "spawnSync\tnode\n",
  );
  assert.match(
    result.stdout,
    /spawns: 1 from 1 files · allowance 1 · over 0 · under 0 · no entry 0\n/u,
  );
});

// On a tree that is not clean, counting and reporting never decide the result.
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

test("a test file that is gone when the report is built is a warning on a dirty tree", (t) => {
  const root = scratch(t);
  const vanishing = join(root, "vanishing.test.mjs");
  writeFileSync(
    vanishing,
    `import { rmSync } from "node:fs";
import { test } from "node:test";
test("passes, then removes its own file", () => { rmSync(new URL(import.meta.url)); });
`,
  );
  const repo = committedRepo(root, { "keep.txt": "keep" });
  writeFileSync(join(repo, "uncommitted.txt"), "not committed\n");
  const result = runIn(repo, [vanishing], "{}");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(
    result.stderr,
    /^spawn report: cannot resolve .*vanishing\.test\.mjs: .+\n/mu,
  );
});

test("on a clean tree a counted file the report cannot resolve fails the run", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "keep.txt": "keep" });
  const vanishing = join(repo, "vanishing.test.mjs");
  writeFileSync(
    vanishing,
    `import { rmSync } from "node:fs";
import { test } from "node:test";
test("passes, then removes its own file", () => { rmSync(new URL(import.meta.url)); });
`,
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "vanishing");
  const result = runIn(repo, [vanishing], "{}");
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stderr, /spawn report: cannot resolve .*vanishing/u);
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

// The runner reads the tree before the tests and hands it to the report. The
// repository is a fixture, so the result does not depend on the factory checkout.
test("the runner passes its reading of a dirty tree through to the report", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "spawner.test.mjs": oneSpawn });
  writeFileSync(join(repo, "uncommitted.txt"), "not committed\n");
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, '{"spawner.test.mjs": 0}\n');
  const result = runIn(
    repo,
    ["spawner.test.mjs"],
    `{ spawnAllowancePath: ${JSON.stringify(allowancePath)} }`,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(
    result.stdout,
    /over 1 \(dirty tree\)[^\n]*\nover allowance \(not comparable, dirty tree\):\n {2}spawner\.test\.mjs 1 \(allowed 0\)\n/u,
  );
});

test("the same run on a clean tree reports the file as plainly over allowance and fails", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "spawner.test.mjs": oneSpawn });
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, '{"spawner.test.mjs": 0}\n');
  const result = runIn(
    repo,
    ["spawner.test.mjs"],
    `{ spawnAllowancePath: ${JSON.stringify(allowancePath)} }`,
  );
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stdout, /over 1 · [^\n]*\nover allowance:\n/u);
  assert.match(result.stdout, /spawn check failed[^\n]*\n/iu);
  assert.match(result.stdout, /npm run test:spawn-allowance/u);
});

test("a clean tree with a file at its allowance passes, and --no-spawn-count skips the check", (t) => {
  const root = scratch(t);
  const repo = committedRepo(root, { "spawner.test.mjs": oneSpawn });
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, '{"spawner.test.mjs": 1}\n');
  const at = runIn(
    repo,
    ["spawner.test.mjs"],
    `{ spawnAllowancePath: ${JSON.stringify(allowancePath)} }`,
  );
  assert.equal(at.status, 0, at.stderr + at.stdout);
  writeFileSync(allowancePath, '{"spawner.test.mjs": 0}\n');
  const skipped = runIn(
    repo,
    ["spawner.test.mjs"],
    `{ countSpawns: false, spawnAllowancePath: ${JSON.stringify(allowancePath)} }`,
  );
  assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
  assert.ok(!skipped.stdout.includes("spawns:"), skipped.stdout);
});

test("an allowance update on a dirty tree is refused before any test runs, and writes nothing", (t) => {
  const root = scratch(t);
  const marker = join(root, "ran");
  const repo = committedRepo(root, {
    "marker.test.mjs": `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("leaves a marker", () => { writeFileSync(${JSON.stringify(marker)}, "ran"); });
`,
  });
  writeFileSync(join(repo, "uncommitted.txt"), "not committed\n");
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, '{"other.test.ts": 3}\n');
  const result = runIn(
    repo,
    ["marker.test.mjs"],
    `{ updateSpawnAllowance: true, spawnAllowancePath: ${JSON.stringify(allowancePath)} }`,
  );
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /dirty tree/u);
  assert.equal(readFileSync(allowancePath, "utf8"), '{"other.test.ts": 3}\n');
  assert.ok(!existsSync(marker), "a test ran");
});

test("--no-spawn-count with --update-spawn-allowance is an error, not a silent skip", (t) => {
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
  const result = runRunner([
    "--no-spawn-count",
    "--update-spawn-allowance",
    probe,
  ]);
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(
    result.stderr,
    /--update-spawn-allowance .*--no-spawn-count|--no-spawn-count .*--update-spawn-allowance/u,
  );
  assert.ok(!existsSync(marker), "a test ran");
});
