import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import {
  mutationToolChanged,
  strykerEntries,
  touchesMutationTool,
} from "./ci-mutation-tool-trigger.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

const lockfile = (
  strykerVersion: string,
  { tslib = "2.8.1", ajv = "8.20.0" } = {},
) => `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@stryker-mutator/core':
        specifier: ${strykerVersion}
        version: ${strykerVersion}(@types/node@24.19.2)
      oxlint:
        specifier: 1.94.0
        version: 1.94.0

packages:

  '@stryker-mutator/core@${strykerVersion}':
    resolution: {integrity: sha512-aaa}
    hasBin: true

  ajv@${ajv}:
    resolution: {integrity: sha512-bbb}

snapshots:

  '@stryker-mutator/core@${strykerVersion}(@types/node@24.19.2)':
    dependencies:
      ajv: ${ajv}
      tslib: ${tslib}

  '@stryker-mutator/util@${strykerVersion}': {}

  tslib@${tslib}: {}
`;

function repo(t: test.TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "mutation-trigger-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  createScratchRepo(root);
  const write = (changes: Record<string, string>) => {
    for (const [file, text] of Object.entries(changes)) {
      mkdirSync(join(root, dirname(file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  };
  const commit = (changes: Record<string, string>, message: string) => {
    write(changes);
    git(root, "add", "-A");
    git(root, "commit", "-qm", message);
    return git(root, "rev-parse", "HEAD");
  };
  const base = commit(files, "base");
  return { root, commit, base };
}

const tracked = {
  "pnpm-lock.yaml": lockfile("10.1.1"),
  "coordinator/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "docs/a.md": "a\n",
  "scripts/a.ts": "export {};\n",
};

test("the mutation tool's files, and no others, are its trigger paths", () => {
  for (const path of [
    "scripts/mutation.ts",
    "scripts/mutation/run.ts",
    "scripts/mutation-node-runner.ts",
    "scripts/mutation-run.test.ts",
    "scripts/mutation.test.mjs",
    "scripts/test-support/mutation-repository.ts",
    "stryker.config.json",
    "stryker.conf.mjs",
  ])
    assert.equal(touchesMutationTool(path), true, path);
  for (const path of [
    "scripts/hang-bounds.ts",
    "scripts/hang-bounds.test.ts",
    "scripts/unit-test-files.ts",
    "scripts/ci-mutation-tool-trigger.ts",
    "docs/mutation-testing.md",
    ".github/workflows/mutation.yml",
    "coordinator/mutation.ts",
    "scripts/ratchet/mutation.ts",
    "pnpm-lock.yaml",
  ])
    assert.equal(touchesMutationTool(path), false, path);
});

test("Stryker entries cover its importer, package and snapshot lines and its dependency lines, not other packages", () => {
  const entries = strykerEntries(lockfile("10.1.1"));
  assert.equal(entries.length, 4);
  assert.deepEqual(
    strykerEntries(lockfile("10.1.1", { ajv: "8.21.0" })).filter(
      (entry) => !entries.includes(entry),
    ).length,
    1,
  );
  assert.deepEqual(
    strykerEntries(lockfile("10.1.1").replace("oxlint", "oxfmt")),
    entries,
  );
  assert.deepEqual(strykerEntries(""), []);
});

test("a change that touches none of the mutation tool's files does not run its tests", (t) => {
  const { root, commit, base } = repo(t, tracked);
  commit(
    { "docs/a.md": "b\n", "scripts/a.ts": "export const a = 1;\n" },
    "edit",
  );
  const result = mutationToolChanged({ cwd: root, base, head: "HEAD" });
  assert.equal(result.run, false);
});

for (const path of [
  "scripts/mutation/snapshot.ts",
  "scripts/mutation-run.test.ts",
  "scripts/test-support/mutation-repository.ts",
]) {
  test(`a change to ${path} runs the mutation tool's tests and names the file`, (t) => {
    const { root, commit, base } = repo(t, { ...tracked, [path]: "a\n" });
    commit({ [path]: "b\n" }, "edit");
    const result = mutationToolChanged({ cwd: root, base, head: "HEAD" });
    assert.equal(result.run, true);
    assert.match(result.reason, new RegExp(path.replace(/[./]/g, "\\$&")));
  });
}

test("deleting or renaming away a mutation file still runs the tests", (t) => {
  const { root, commit, base } = repo(t, {
    ...tracked,
    "scripts/mutation.ts": "a\n",
  });
  git(root, "mv", "scripts/mutation.ts", "scripts/renamed.ts");
  commit({}, "rename");
  assert.equal(
    mutationToolChanged({ cwd: root, base, head: "HEAD" }).run,
    true,
  );
});

test("a lockfile change counts only when Stryker's lines changed", (t) => {
  const { root, commit, base } = repo(t, tracked);
  const unrelated = commit(
    { "pnpm-lock.yaml": lockfile("10.1.1").replace("1.94.0", "1.95.0") },
    "bump oxlint",
  );
  const result = mutationToolChanged({ cwd: root, base, head: unrelated });
  assert.equal(result.run, false);
  assert.match(result.reason, /no Stryker/);
  for (const [name, text] of [
    ["a Stryker version", lockfile("10.2.0")],
    [
      "a dependency line of a Stryker snapshot",
      lockfile("10.1.1", { tslib: "2.9.0" }),
    ],
  ] as const) {
    const head = commit({ "pnpm-lock.yaml": text }, name);
    const changed = mutationToolChanged({ cwd: root, base, head });
    assert.equal(changed.run, true, name);
    assert.match(changed.reason, /pnpm-lock\.yaml/);
  }
});

test("the coordinator lockfile counts the same way", (t) => {
  const { root, commit, base } = repo(t, tracked);
  const head = commit(
    { "coordinator/pnpm-lock.yaml": lockfile("10.1.1") },
    "add",
  );
  assert.equal(mutationToolChanged({ cwd: root, base, head }).run, true);
});

test("a base that has moved on with mutation changes does not count against the branch", (t) => {
  const { root, commit } = repo(t, {
    ...tracked,
    "scripts/mutation.ts": "a\n",
  });
  git(root, "switch", "-q", "-c", "topic");
  commit({ "docs/a.md": "topic\n" }, "topic");
  git(root, "switch", "-q", "main");
  const mainTip = commit({ "scripts/mutation.ts": "b\n" }, "main moves");
  git(root, "switch", "-q", "topic");
  assert.equal(
    mutationToolChanged({ cwd: root, base: mainTip, head: "topic" }).run,
    false,
  );
});

test("a base that cannot be compared runs the tests rather than skipping them", (t) => {
  const { root } = repo(t, tracked);
  const result = mutationToolChanged({
    cwd: root,
    base: "0".repeat(40),
    head: "HEAD",
  });
  assert.equal(result.run, true);
  assert.match(result.reason, /cannot compare/);
});

test("the command prints true or false, says why on stderr and rejects bad usage", (t) => {
  const { root, commit, base } = repo(t, tracked);
  const cli = join(import.meta.dirname, "ci-mutation-tool-trigger.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
    });
  commit({ "docs/a.md": "b\n" }, "docs");
  const quiet = run(base);
  assert.deepEqual([quiet.status, quiet.stdout], [0, "false\n"]);
  commit({ "scripts/mutation.ts": "x\n" }, "tool");
  const loud = run(base, "HEAD");
  assert.deepEqual([loud.status, loud.stdout], [0, "true\n"]);
  assert.match(loud.stderr, /scripts\/mutation\.ts/);
  const bad = run();
  assert.equal(bad.status, 2);
  assert.match(
    bad.stderr,
    /usage: node scripts\/ci-mutation-tool-trigger\.ts <base> \[head\]/,
  );
});

test("ci.yml runs the mutation tool's tests as a step of the existing job, only when the trigger says so", () => {
  const workflow = readFileSync(
    join(import.meta.dirname, "../.github/workflows/ci.yml"),
    "utf8",
  );
  const step = workflow
    .split("\n      - ")
    .find((text) => text.includes("scripts/ci-mutation-tool-trigger.ts"));
  assert.ok(step, "ci.yml has no step that runs the trigger");
  assert.match(step, /name: .*mutation tool/i);
  assert.match(step, /npm run test:mutation-tool/);
  assert.match(
    step,
    /MUTATION_TOOL_BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.before \|\| 'HEAD\^' \}\}/,
  );
});
