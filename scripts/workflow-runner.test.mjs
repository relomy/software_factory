import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

// A job's `runs-on` is either the CI_RUNNER_MODE expression copied from ci.yml
// or a self-hosted label array. A hard-coded hosted label such as
// `ubuntu-latest` bypasses the runner switch (see docs/ci.md, Runner selection).
const RUNNER_MODE = /^\$\{\{.*\bvars\.CI_RUNNER_MODE\b.*\}\}$/;
const SELF_HOSTED = /^\[\s*self-hosted\b[^\]]*\]$/;

function invalidRunsOn(workflow) {
  return [...workflow.matchAll(/^[ \t]*runs-on:[ \t]*(.+?)[ \t]*$/gm)]
    .map((match) => match[1])
    .filter((value) => !RUNNER_MODE.test(value) && !SELF_HOSTED.test(value));
}

test("flags a hard-coded hosted runner label", () => {
  assert.deepEqual(invalidRunsOn("    runs-on: ubuntu-latest\n"), [
    "ubuntu-latest",
  ]);
  assert.deepEqual(invalidRunsOn("    runs-on: [ubuntu-latest]\n"), [
    "[ubuntu-latest]",
  ]);
});

test("accepts the CI_RUNNER_MODE expression and self-hosted label arrays", () => {
  const modeExpression =
    "runs-on: ${{ fromJSON(vars.CI_RUNNER_MODE == 'self-hosted' && '[\"self-hosted\"]' || '[\"ubuntu-latest\"]') }}";
  assert.deepEqual(invalidRunsOn(modeExpression), []);
  assert.deepEqual(
    invalidRunsOn("runs-on: [self-hosted, macOS, ARM64, software-factory-ci]"),
    []
  );
});

test("every workflow job selects its runner through CI_RUNNER_MODE or self-hosted labels", () => {
  const directory = ".github/workflows";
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
