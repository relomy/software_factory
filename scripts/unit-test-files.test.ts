import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gitChildEnv } from "../coordinator/git-env.ts";
import {
  MUTATION_TOOL_TESTS,
  UNIT_TEST_GLOBS,
  unitTestFiles,
  unitTestPart,
} from "./unit-test-files.ts";

const repoRoot = join(import.meta.dirname, "..");

function trackedTestFiles(): string[] {
  return execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "*.test.*",
    ],
    { cwd: repoRoot, env: gitChildEnv(), encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
}

function scratchTree(t: test.TestContext, files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "unit-test-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  return root;
}

test("every test file in the repository is in exactly one of the general suite and the mutation tool's list", () => {
  const general = new Set(unitTestFiles("general", repoRoot));
  const tool = new Set(unitTestFiles("mutation-tool", repoRoot));
  const overlap = [...general].filter((file) => tool.has(file));
  assert.deepEqual(overlap, []);
  const tracked = trackedTestFiles();
  const unplaced = tracked.filter(
    (file) => !general.has(file) && !tool.has(file),
  );
  assert.deepEqual(unplaced, []);
  assert.deepEqual(
    [...general, ...tool].filter((file) => !tracked.includes(file)),
    [],
  );
});

test("the mutation tool's list is every mutation test file and nothing else", () => {
  const named = trackedTestFiles().filter((file) =>
    /^scripts\/mutation[^/]*\.test\.(mjs|ts)$/.test(file),
  );
  assert.deepEqual([...MUTATION_TOOL_TESTS].sort(), named.sort());
});

test("hangBounds' mutation-mode tests stay in the general suite", () => {
  assert.ok(
    unitTestFiles("general", repoRoot).includes("scripts/hang-bounds.test.ts"),
  );
  assert.ok(!MUTATION_TOOL_TESTS.includes("scripts/hang-bounds.test.ts"));
});

test("the general suite drops only the listed files and a stale entry fails loudly", (t) => {
  const kept = [
    "coordinator/a.test.mjs",
    "scripts/b.test.ts",
    "scripts/hang-bounds.test.ts",
  ];
  const root = scratchTree(t, [...kept, ...MUTATION_TOOL_TESTS]);
  assert.deepEqual(unitTestFiles("general", root), kept);
  assert.deepEqual(
    [...unitTestFiles("mutation-tool", root)].sort(),
    [...MUTATION_TOOL_TESTS].sort(),
  );
  const missing = scratchTree(t, kept);
  assert.throws(
    () => unitTestFiles("general", missing),
    /mutation tool.*not found/s,
  );
  assert.throws(() => unitTestFiles("mutation-tool", missing), /not found/);
});

test("the unit-test globs are the four top-level test globs", () => {
  assert.deepEqual(UNIT_TEST_GLOBS, [
    "coordinator/*.test.mjs",
    "coordinator/*.test.ts",
    "scripts/*.test.mjs",
    "scripts/*.test.ts",
  ]);
});

test("the command prints one file per line, and rejects an unknown set", () => {
  const cli = join(import.meta.dirname, "unit-test-files.ts");
  const tool = spawnSync(process.execPath, [cli, "mutation-tool"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(tool.status, 0);
  assert.deepEqual(
    tool.stdout.trimEnd().split("\n").sort(),
    [...MUTATION_TOOL_TESTS].sort(),
  );
  const bad = spawnSync(process.execPath, [cli, "slow"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);
  assert.match(
    bad.stderr,
    /usage: node scripts\/unit-test-files\.ts general\|mutation-tool/,
  );
});

test("package.json runs the general suite and the mutation tool's tests through the unit runner", () => {
  const { scripts } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  assert.equal(
    scripts["test:unit:inner"],
    "node scripts/run-unit-tests.ts $(node scripts/unit-test-files.ts general)",
  );
  assert.equal(
    scripts["test:mutation-tool"],
    "node scripts/run-unit-tests.ts $(node scripts/unit-test-files.ts mutation-tool)",
  );
});

test("each mutation command runs the mutation tool's tests first and stops if they fail", () => {
  const { scripts } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  for (const mode of ["staged", "diff", "paths"])
    assert.equal(
      scripts[`mutation:${mode}`],
      `npm run test:mutation-tool && node scripts/mutation.ts ${mode}`,
    );
});

test("the parts together hold every general test file exactly once, for 1, 2 and 3 parts", () => {
  const general = unitTestFiles("general", repoRoot);
  for (const count of [1, 2, 3]) {
    const parts = Array.from({ length: count }, (_, index) =>
      unitTestPart(general, index + 1, count),
    );
    assert.deepEqual(parts.flat().sort(), [...general].sort(), `${count}`);
    assert.equal(new Set(parts.flat()).size, general.length, `${count}`);
  }
  assert.deepEqual(unitTestPart(general, 1, 1), general);
});

test("part 1 of 2 is every other file starting at the first, and part 2 is the rest", () => {
  const files = ["a", "b", "c", "d", "e"];
  assert.deepEqual(unitTestPart(files, 1, 2), ["a", "c", "e"]);
  assert.deepEqual(unitTestPart(files, 2, 2), ["b", "d"]);
  assert.deepEqual(unitTestPart(files, 3, 3), ["c"]);
});

test("an invalid part or part count is an error", () => {
  const files = ["a", "b"];
  for (const [part, count] of [
    [0, 2],
    [3, 2],
    [1, 0],
    [-1, 2],
    [1.5, 2],
    [Number.NaN, 2],
    [1, Number.NaN],
  ] as const)
    assert.throws(
      () => unitTestPart(files, part, count),
      /part .* of .*/,
      `${part} of ${count}`,
    );
});

test("the command takes a part and a part count, and any other arguments are a usage error", () => {
  const cli = join(import.meta.dirname, "unit-test-files.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: repoRoot,
      encoding: "utf8",
    });
  const general = unitTestFiles("general", repoRoot);
  const one = run("general", "1", "2");
  assert.equal(one.status, 0);
  assert.deepEqual(
    one.stdout.trimEnd().split("\n"),
    unitTestPart(general, 1, 2),
  );
  assert.deepEqual(
    run("general", "2", "2").stdout.trimEnd().split("\n"),
    unitTestPart(general, 2, 2),
  );
  assert.deepEqual(run("general").stdout.trimEnd().split("\n"), general);
  for (const args of [
    ["general", "1"],
    ["general", "3", "2"],
    ["general", "0", "2"],
    ["general", "1", "0"],
    ["general", "a", "2"],
    ["general", "1.5", "2"],
    ["general", "1", "2", "3"],
    ["mutation-tool", "1", "2"],
  ]) {
    const bad = run(...args);
    assert.equal(bad.status, 2, args.join(" "));
    assert.equal(bad.stdout, "", args.join(" "));
    assert.match(bad.stderr, /usage: node scripts\/unit-test-files\.ts/);
  }
});
