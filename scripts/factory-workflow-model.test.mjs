import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The model is chosen per operation in the "Run the coordinator" step of
// factory.yml (docs/ci.md, Factory requests). These tests pin that mapping so a
// later edit cannot silently send Review back to the Luna model.
const workflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)),
  "utf8"
);

// The `run:` script of the coordinator step, with its indentation removed.
function coordinatorScript(text) {
  const lines = text.split("\n");
  const start = lines.findIndex(
    (line) => line.trim() === "- name: Run the coordinator"
  );
  assert.notEqual(start, -1, "the Run the coordinator step is missing");
  const runAt = lines.findIndex(
    (line, index) => index > start && line.trim() === "run: |"
  );
  assert.notEqual(runAt, -1, "the coordinator step has no run block");
  const indent = lines[runAt].match(/^ */)[0].length + 2;
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== "" && line.match(/^ */)[0].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

const script = coordinatorScript(workflow);

// Runs the operation's case block from the coordinator script and returns the
// model variable it sets.
function modelFor(operation) {
  const begin = script.indexOf('case "$OPERATION" in');
  assert.notEqual(begin, -1, "the coordinator script has no operation case");
  const end = script.indexOf("esac", begin) + "esac".length;
  const caseBlock = script.slice(begin, end);
  const result = spawnSync(
    "bash",
    ["-c", `${caseBlock}\nprintf '%s' "$model"`],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, OPERATION: operation },
    }
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("review runs on gpt-6.1-terra", () => {
  assert.equal(modelFor("review"), "gpt-6.1-terra");
});

test("implement and explore stay on gpt-6-luna", () => {
  assert.equal(modelFor("implement"), "gpt-6-luna");
  assert.equal(modelFor("explore"), "gpt-6-luna");
});

test("the coordinator receives the per-operation model, not a literal", () => {
  assert.match(script, /--model "\$model"/);
  assert.doesNotMatch(script, /--model\s+gpt-/);
});
