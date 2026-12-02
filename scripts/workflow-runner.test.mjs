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

// The `runs-on` value of each job: inline, or a block list joined as `[a, b]`.
function runsOnValues(workflow) {
  const lines = workflow.split("\n");
  const values = [];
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

function invalidRunsOn(workflow) {
  return runsOnValues(workflow).filter(
    (value) => !RUNNER_MODES.includes(value) && !SELF_HOSTED.test(value)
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
      "  job:\n    runs-on:\n      - ubuntu-latest\n    steps: []\n"
    ),
    ["[ubuntu-latest]"]
  );
  assert.deepEqual(invalidRunsOn("    runs-on:\n    steps: []\n"), [""]);
  assert.deepEqual(
    invalidRunsOn("    runs-on:\n      - self-hosted\n      - macOS\n"),
    []
  );
});

test("tolerates a trailing comment", () => {
  assert.deepEqual(
    invalidRunsOn("runs-on: [self-hosted, macOS] # the Mac\n"),
    []
  );
  assert.deepEqual(invalidRunsOn("runs-on: ubuntu-latest # hosted\n"), [
    "ubuntu-latest",
  ]);
});

test("accepts only the exact CI_RUNNER_MODE expression and self-hosted label arrays", () => {
  assert.deepEqual(invalidRunsOn(`runs-on: ${RUNNER_MODE}`), []);
  assert.deepEqual(
    invalidRunsOn(`runs-on: ${RUNNER_MODE_WITH_DISPATCH_INPUT}`),
    []
  );
  assert.deepEqual(
    invalidRunsOn("runs-on: [self-hosted, macOS, ARM64, software-factory-ci]"),
    []
  );
  const loose = "${{ vars.CI_RUNNER_MODE && 'ubuntu-latest' }}";
  assert.deepEqual(invalidRunsOn(`runs-on: ${loose}`), [loose]);
  const looseInput =
    "${{ fromJSON((inputs.runner || vars.CI_RUNNER_MODE) && '[\"ubuntu-latest\"]') }}";
  assert.deepEqual(invalidRunsOn(`runs-on: ${looseInput}`), [looseInput]);
});

test("every workflow job selects its runner through CI_RUNNER_MODE or self-hosted labels", () => {
  const directory = fileURLToPath(
    new URL("../.github/workflows", import.meta.url)
  );
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.notEqual(files.length, 0);
  for (const name of files) {
    const workflow = readFileSync(`${directory}/${name}`, "utf8");
    assert.deepEqual(
      invalidRunsOn(workflow),
      [],
      `${name}: copy runs-on from ci.yml or use self-hosted labels (docs/ci.md)`
    );
  }
});
