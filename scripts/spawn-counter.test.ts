import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const preload = new URL(
  "./run-unit-tests/spawn-count-preload.ts",
  import.meta.url,
).href;

// A probe makes one call through every child_process entry point that starts a
// process, and prints what each returned, so a behaviour change shows up as a
// different result and not only as a different count.
const probe = `
import cp from "node:child_process";
import { promisify } from "node:util";
const node = process.execPath;
const quoted = JSON.stringify(node);
const done = (child) => new Promise((resolve) => child.on("close", resolve));
const results = {};
results.spawnSync = cp.spawnSync(node, ["-p", "1"], { encoding: "utf8" }).stdout.trim();
results.execFileSync = cp.execFileSync(node, ["-p", "2"], { encoding: "utf8" }).trim();
results.execSync = cp.execSync(quoted + " -p 3", { encoding: "utf8" }).trim();
const spawned = cp.spawn(node, ["-p", "4"], { stdio: "ignore" });
results.spawn = await done(spawned);
results.execFile = await new Promise((resolve) =>
  cp.execFile(node, ["-p", "5"], (error, stdout) => resolve(stdout.trim())));
results.exec = await new Promise((resolve) =>
  cp.exec(quoted + " -p 6", (error, stdout) => resolve(stdout.trim())));
const promisifiedFile = await promisify(cp.execFile)(node, ["-p", "7"]);
results.promisifiedExecFile = { keys: Object.keys(promisifiedFile), stdout: promisifiedFile.stdout.trim() };
const promisifiedShell = await promisify(cp.exec)(quoted + " -p 8");
results.promisifiedExec = { keys: Object.keys(promisifiedShell), stdout: promisifiedShell.stdout.trim() };
results.fork = await done(cp.fork(new URL("./child.mjs", import.meta.url), [], { stdio: "ignore" }));
results.identity = [cp.spawn.name, cp.execFile.name, cp.exec.name, typeof promisify.custom];
console.log(JSON.stringify(results));
`;

// The forked child starts one process of its own: its count belongs to the probe's file.
const child = `
import { spawnSync } from "node:child_process";
spawnSync(process.execPath, ["-p", "9"]);
`;

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "spawn-counter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runProbe(
  root: string,
  env: Record<string, string | undefined>,
  file = "probe.test.mjs",
) {
  writeFileSync(join(root, file), probe);
  writeFileSync(join(root, "child.mjs"), child);
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.NODE_OPTIONS;
  delete base.FACTORY_SPAWN_COUNT_DIR;
  delete base.FACTORY_SPAWN_COUNT_FILE;
  const result = spawnSync(process.execPath, [join(root, file)], {
    cwd: root,
    env: { ...base, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function parseResults(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function counts(dir: string): Record<string, number> {
  return Object.fromEntries(
    readdirSync(dir).map((name) => [
      decodeURIComponent(name),
      readFileSync(join(dir, name), "utf8").trim().split("\n").length,
    ]),
  );
}

test("counts each process Node starts, including those of Node subprocesses, under the test file", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  mkdirSync(dir);
  runProbe(root, {
    NODE_OPTIONS: `--import=${preload}`,
    FACTORY_SPAWN_COUNT_DIR: dir,
  });
  // Nine calls by the probe (the forked child among them) plus the one the forked child makes.
  // The `node -p` processes those calls start run the preload too, and start nothing.
  assert.deepEqual(counts(dir), { "probe.test.mjs": 10 });
});

test("does not change what the wrapped calls return", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  mkdirSync(dir);
  const counted = parseResults(
    runProbe(root, {
      NODE_OPTIONS: `--import=${preload}`,
      FACTORY_SPAWN_COUNT_DIR: dir,
    }).stdout,
  );
  const plain = parseResults(runProbe(root, {}).stdout);
  assert.deepEqual(counted, plain);
  // The promisified forms resolve { stdout, stderr } through util.promisify.custom,
  // which a plain wrapper function drops.
  assert.deepEqual(counted.promisifiedExecFile, {
    keys: ["stdout", "stderr"],
    stdout: "7",
  });
});

test("counts each call once, however many wrappers it passes through", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  mkdirSync(dir);
  runProbe(root, {
    NODE_OPTIONS: `--import=${preload}`,
    FACTORY_SPAWN_COUNT_DIR: dir,
  });
  const kinds = readFileSync(join(dir, "probe.test.mjs"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\t")[0])
    .sort();
  assert.deepEqual(kinds, [
    "exec",
    "exec",
    "execFile",
    "execFile",
    "execFileSync",
    "execSync",
    "fork",
    "spawn",
    "spawnSync",
    "spawnSync",
  ]);
});

test("records nothing without a record directory", (t) => {
  const root = scratch(t);
  runProbe(root, { NODE_OPTIONS: `--import=${preload}` });
  assert.deepEqual(readdirSync(root).sort(), ["child.mjs", "probe.test.mjs"]);
});

test("a record directory that cannot be written does not fail the run", (t) => {
  const root = scratch(t);
  const result = runProbe(root, {
    NODE_OPTIONS: `--import=${preload}`,
    FACTORY_SPAWN_COUNT_DIR: join(root, "missing", "dir"),
  });
  assert.equal(parseResults(result.stdout).spawnSync, "1");
});

test("a missing entry point does not crash the process the preload runs in", (t) => {
  const root = scratch(t);
  // With --eval the first extra argument is argv[1]: a test file name, no file.
  const result = spawnSync(
    process.execPath,
    ["--import", preload, "--eval", "0", join(root, "missing.test.mjs")],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        FACTORY_SPAWN_COUNT_DIR: join(root, "counts"),
        FACTORY_SPAWN_COUNT_FILE: "",
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
