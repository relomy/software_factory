import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A job's `runs-on` is either a CI_RUNNER_MODE expression copied from ci.yml
// or a self-hosted label array. A hard-coded hosted label such as
// `ubuntu-latest` bypasses the runner switch (see docs/ci.md, Runner selection).
// ci.yml's expression also honours its manual-dispatch `runner` input, for a
// hosted run that leaves the repository variable alone.
const RUNNER_MODE =
  '${{ fromJSON(vars.CI_RUNNER_MODE == \'self-hosted\' && \'["self-hosted","macOS","ARM64","software-factory-ci"]\' || \'["ubuntu-latest"]\') }}';
const RUNNER_MODE_WITH_DISPATCH_INPUT =
  '${{ fromJSON((inputs.runner || vars.CI_RUNNER_MODE) == \'self-hosted\' && \'["self-hosted","macOS","ARM64","software-factory-ci"]\' || \'["ubuntu-latest"]\') }}';
const RUNNER_MODES = [RUNNER_MODE, RUNNER_MODE_WITH_DISPATCH_INPUT];
const SELF_HOSTED = /^\[\s*self-hosted\b[^\]]*\]$/;
// The forwarder's runner comes from its own variable (ADR 0018), in the forwarder only.
const FORWARDER_RUNS_ON =
  "${{ fromJSON(vars.FACTORY_FORWARDER_RUNS_ON || '[\"ubuntu-latest\"]') }}";

// The `runs-on` value of each job: inline, or a block list joined as `[a, b]`.
function runsOnValues(workflow: string) {
  const lines = workflow.split("\n");
  const values: string[] = [];
  lines.forEach((line, index) => {
    const match = line.match(/^(\s*)runs-on:[ \t]*(.*?)[ \t]*(?:\s#.*)?$/);
    if (!match) return;
    if (match[2]) {
      values.push(match[2]);
      return;
    }
    const items = [];
    for (const next of lines.slice(index + 1)) {
      const item = next.match(/^\s*-\s*(.*?)[ \t]*(?:\s#.*)?$/);
      if (!item || !next.startsWith(`${match[1]} `)) break;
      items.push(item[1]);
    }
    values.push(items.length ? `[${items.join(", ")}]` : "");
  });
  return values;
}

function invalidRunsOn(workflow: string, name?: string) {
  const allowed =
    name === "factory-dispatch.yml"
      ? [...RUNNER_MODES, FORWARDER_RUNS_ON]
      : RUNNER_MODES;
  return runsOnValues(workflow).filter(
    (value) => !allowed.includes(value) && !SELF_HOSTED.test(value),
  );
}

test("flags a hard-coded hosted runner label", () => {
  assert.deepEqual(invalidRunsOn("    runs-on: ubuntu-latest\n"), [
    "ubuntu-latest",
  ]);
  assert.deepEqual(invalidRunsOn("    runs-on: [ubuntu-latest]\n"), [
    "[ubuntu-latest]",
  ]);
});

test("flags block-style and empty runs-on values", () => {
  assert.deepEqual(
    invalidRunsOn(
      "  job:\n    runs-on:\n      - ubuntu-latest\n    steps: []\n",
    ),
    ["[ubuntu-latest]"],
  );
  assert.deepEqual(invalidRunsOn("    runs-on:\n    steps: []\n"), [""]);
  assert.deepEqual(
    invalidRunsOn("    runs-on:\n      - self-hosted\n      - macOS\n"),
    [],
  );
});

test("tolerates a trailing comment", () => {
  assert.deepEqual(
    invalidRunsOn("runs-on: [self-hosted, macOS] # the Mac\n"),
    [],
  );
  assert.deepEqual(invalidRunsOn("runs-on: ubuntu-latest # hosted\n"), [
    "ubuntu-latest",
  ]);
});

test("accepts only the exact CI_RUNNER_MODE expression and self-hosted label arrays", () => {
  assert.deepEqual(invalidRunsOn(`runs-on: ${RUNNER_MODE}`), []);
  assert.deepEqual(
    invalidRunsOn(`runs-on: ${RUNNER_MODE_WITH_DISPATCH_INPUT}`),
    [],
  );
  assert.deepEqual(
    invalidRunsOn("runs-on: [self-hosted, macOS, ARM64, software-factory-ci]"),
    [],
  );
  const loose = "${{ vars.CI_RUNNER_MODE && 'ubuntu-latest' }}";
  assert.deepEqual(invalidRunsOn(`runs-on: ${loose}`), [loose]);
  const looseInput =
    "${{ fromJSON((inputs.runner || vars.CI_RUNNER_MODE) && '[\"ubuntu-latest\"]') }}";
  assert.deepEqual(invalidRunsOn(`runs-on: ${looseInput}`), [looseInput]);
});

test("accepts the forwarder's runner expression in the forwarder only", () => {
  const workflow = `runs-on: ${FORWARDER_RUNS_ON}`;
  assert.deepEqual(invalidRunsOn(workflow, "factory-dispatch.yml"), []);
  assert.deepEqual(invalidRunsOn(workflow, "ci.yml"), [FORWARDER_RUNS_ON]);
});

test("every workflow job selects its runner through CI_RUNNER_MODE or self-hosted labels", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.notEqual(files.length, 0);
  for (const name of files) {
    const workflow = readFileSync(`${directory}/${name}`, "utf8");
    assert.deepEqual(
      invalidRunsOn(workflow, name),
      [],
      `${name}: copy runs-on from ci.yml or use self-hosted labels (docs/ci.md)`,
    );
  }
});

// The workflow and job inventory. docs/ci.md rules that new CI checks are
// steps in the existing `ci.yml` job, so adding a workflow file or a job means
// editing this table on purpose, with the operator's approval in the PR.
const WORKFLOW_INVENTORY = {
  "ci.yml": ["test"],
  "cirunner-smoke.yml": ["smoke"],
  "factory-dispatch.yml": ["dispatch"],
  "factory.yml": ["factory"],
  "manual-product-ci.yml": ["product"],
  "mutation.yml": ["mutation"],
};
const INVENTORY_RULE =
  'docs/ci.md rule: "new CI checks are steps in the existing `ci.yml` job, not new jobs". Add a step to the `test` job in ci.yml instead; change WORKFLOW_INVENTORY only with the operator\'s approval in the PR.';

// Job ids: the two-space-indented keys directly under the top-level `jobs:`.
function jobIds(workflow: string) {
  const ids: string[] = [];
  let inJobs = false;
  for (const line of workflow.split("\n")) {
    if (/^jobs:[ \t]*(?:#.*)?$/.test(line)) {
      inJobs = true;
    } else if (/^\S/.test(line) && !line.startsWith("#")) {
      inJobs = false;
    } else if (inJobs) {
      const match = line.match(/^ {2}["']?([\w-]+)["']?:/);
      if (match) ids.push(match[1]!);
    }
  }
  return ids;
}

// One message per added or removed workflow file or job; empty when the
// actual inventory (file name -> job ids) equals the expected one.
function inventoryProblems(
  actual: Record<string, string[]>,
  expected: Record<string, string[]>,
) {
  const problems: string[] = [];
  for (const name of Object.keys(actual)) {
    if (!(name in expected)) {
      problems.push(`added workflow file ${name}`);
      continue;
    }
    for (const id of actual[name]!) {
      if (!expected[name]!.includes(id)) {
        problems.push(`added job "${id}" in ${name}`);
      }
    }
  }
  for (const name of Object.keys(expected)) {
    if (!(name in actual)) {
      problems.push(`removed workflow file ${name}`);
      continue;
    }
    for (const id of expected[name]!) {
      if (!actual[name]!.includes(id)) {
        problems.push(`removed job "${id}" in ${name}`);
      }
    }
  }
  return problems;
}

function inventoryFailure(problems: string[]) {
  return `${problems.join("; ")}. ${INVENTORY_RULE}`;
}

test("jobIds reads the top-level job keys only", () => {
  const workflow =
    'name: x\non:\n  push:\njobs:\n  test:\n    runs-on: a\n    steps:\n      - run: x\n  "other-job":\n    needs: test\nenv:\n  late: 1\n';
  assert.deepEqual(jobIds(workflow), ["test", "other-job"]);
  assert.deepEqual(jobIds("on:\n  push:\n"), []);
});

test("inventoryProblems names an added file, an added job and a removed job", () => {
  const expected = { "ci.yml": ["test"] };
  assert.deepEqual(inventoryProblems(expected, expected), []);
  assert.deepEqual(
    inventoryProblems({ "ci.yml": ["test"], "scratch.yml": ["x"] }, expected),
    ["added workflow file scratch.yml"],
  );
  assert.deepEqual(
    inventoryProblems({ "ci.yml": ["test", "lint"] }, expected),
    ['added job "lint" in ci.yml'],
  );
  assert.deepEqual(inventoryProblems({ "ci.yml": [] }, expected), [
    'removed job "test" in ci.yml',
  ]);
  assert.deepEqual(inventoryProblems({}, expected), [
    "removed workflow file ci.yml",
  ]);
  assert.match(
    inventoryFailure(["added workflow file scratch.yml"]),
    /added workflow file scratch\.yml.*new CI checks are steps in the existing `ci\.yml` job/,
  );
});

test("the workflow and job inventory matches WORKFLOW_INVENTORY (docs/ci.md)", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const actual: Record<string, string[]> = {};
  for (const name of readdirSync(directory).filter((n) => /\.ya?ml$/.test(n))) {
    actual[name] = jobIds(readFileSync(`${directory}/${name}`, "utf8"));
  }
  const problems = inventoryProblems(actual, WORKFLOW_INVENTORY);
  assert.deepEqual(problems, [], inventoryFailure(problems));
});
