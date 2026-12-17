import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Every job runs on a GitHub-hosted runner, and no workflow names a
// self-hosted one, in any form (docs/ci.md, Runners). `runs-on` is a hosted
// label, or, in the forwarder only, the FACTORY_FORWARDER_RUNS_ON expression
// (ADR 0018), which names no label itself.
const HOSTED_LABELS = ["ubuntu-latest", "macos-latest"];
const SELF_HOSTED = /self-hosted/iu;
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
  return runsOnValues(workflow).filter(
    (value) =>
      !(
        HOSTED_LABELS.includes(value) ||
        (name === "factory-dispatch.yml" && value === FORWARDER_RUNS_ON)
      ),
  );
}

test("accepts the hosted labels", () => {
  assert.deepEqual(invalidRunsOn("    runs-on: ubuntu-latest\n"), []);
  assert.deepEqual(invalidRunsOn("    runs-on: macos-latest # Seatbelt\n"), []);
});

test("flags a self-hosted label in any form", () => {
  for (const workflow of [
    "runs-on: self-hosted\n",
    "runs-on: [self-hosted, macOS, ARM64, software-factory-ci]\n",
    "runs-on: [Self-Hosted]\n",
    'runs-on: ${{ fromJSON(\'["self-hosted","macOS"]\') }}\n',
    "runs-on:\n  - self-hosted\n  - macOS\n",
    "runs-on:\n  group: mac\n  labels: [self-hosted]\n",
  ]) {
    assert.notDeepEqual(invalidRunsOn(workflow), [], workflow);
  }
});

test("flags a runner expression and an empty runs-on", () => {
  const loose = "${{ vars.CI_RUNNER_MODE && 'ubuntu-latest' }}";
  assert.deepEqual(invalidRunsOn(`runs-on: ${loose}`), [loose]);
  assert.deepEqual(invalidRunsOn("    runs-on:\n    steps: []\n"), [""]);
  assert.deepEqual(
    invalidRunsOn("  job:\n    runs-on:\n      - ubuntu-latest\n"),
    ["[ubuntu-latest]"],
  );
});

test("accepts the forwarder's runner expression in the forwarder only", () => {
  const workflow = `runs-on: ${FORWARDER_RUNS_ON}`;
  assert.deepEqual(invalidRunsOn(workflow, "factory-dispatch.yml"), []);
  assert.deepEqual(invalidRunsOn(workflow, "ci.yml"), [FORWARDER_RUNS_ON]);
});

test("every workflow job runs on a hosted runner", () => {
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
      `${name}: use ubuntu-latest or macos-latest (docs/ci.md)`,
    );
    assert.doesNotMatch(workflow, SELF_HOSTED, name);
    assert.doesNotMatch(workflow, /CI_RUNNER_MODE/u, name);
  }
});

test("ci.yml, macos-seatbelt.yml and mutation.yml run on hosted runners only", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const runs = (name: string) =>
    runsOnValues(readFileSync(`${directory}/${name}`, "utf8"));
  assert.deepEqual(runs("ci.yml"), ["ubuntu-latest"]);
  assert.deepEqual(runs("macos-seatbelt.yml"), ["macos-latest"]);
  assert.deepEqual(runs("mutation.yml"), ["ubuntu-latest"]);
});

test("the macOS job selects the Command Line Tools before the tests", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const job = readFileSync(`${directory}/macos-seatbelt.yml`, "utf8");
  const select = job.indexOf(
    "sudo xcode-select -s /Library/Developer/CommandLineTools",
  );
  assert.notEqual(select, -1);
  assert.ok(select < job.indexOf("npm run test:unit"));
  assert.match(job, /FACTORY_LIST_SKIPS: "1"/u);
  assert.match(job, /FACTORY_UNIT_SUITE_TIMEOUT_MS: "750000"/u);
  assert.match(job, /timeout-minutes: 20\n/u);
});

test("the macOS workflow runs on main pushes, nightly and dispatch, not on pull requests", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const workflow = readFileSync(`${directory}/macos-seatbelt.yml`, "utf8");
  const triggers = workflow.slice(
    workflow.indexOf("\non:\n"),
    workflow.indexOf("\npermissions:"),
  );
  assert.match(triggers, /^ {2}push:\n {4}branches: \[main\]$/mu);
  assert.match(triggers, /^ {2}schedule:$/mu);
  assert.match(triggers, /^ {2}workflow_dispatch:$/mu);
  assert.doesNotMatch(workflow, /pull_request/u);
});

test("the hosted CI job uploads spawn-counts.json", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url),
  );
  const workflow = readFileSync(`${directory}/ci.yml`, "utf8");
  assert.match(workflow, /uses: actions\/upload-artifact@[0-9a-f]{40} /u);
  assert.match(workflow, /path: spawn-counts\.json/u);
});

// The workflow and job inventory. docs/ci.md rules that new CI checks are
// steps in the existing `ci.yml` job, so adding a workflow file or a job means
// editing this table on purpose, with the operator's approval in the PR.
const WORKFLOW_INVENTORY = {
  "ci.yml": ["test"],
  "factory-dispatch.yml": ["dispatch"],
  "macos-seatbelt.yml": ["seatbelt"],
  "mutation.yml": ["mutation"],
};
const INVENTORY_RULE =
  'docs/ci.md rule: "new CI checks are steps in the existing `ci.yml` job, not new jobs" (the advisory macOS `seatbelt` job in `macos-seatbelt.yml` is the one exception). Add a step to the `test` job in ci.yml instead; change WORKFLOW_INVENTORY only with the operator\'s approval in the PR.';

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
