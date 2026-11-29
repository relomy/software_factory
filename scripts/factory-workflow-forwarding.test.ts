import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The "Validate the request" step of factory.yml is the first gate of a
// forwarded request (docs/ci.md, Forwarded requests). These tests run its shell.
const lines = readFileSync(
  fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)),
  "utf8"
).split("\n");

function validationScript() {
  const start = lines.findIndex(
    (line) => line.trim() === "- name: Validate the request"
  );
  const end = lines.findIndex(
    (line, index) => index > start && line.trim() === "- name: Check out main"
  );
  assert.ok(start !== -1 && end !== -1, "the validation step is missing");
  const [run, ...body] = lines.slice(start + 1, end);
  assert.equal(run?.trim(), "run: |");
  return body.map((line) => line.slice(10)).join("\n");
}

const script = validationScript();

function accepts(
  repository: string,
  operation: string,
  event = "workflow_dispatch"
) {
  return (
    spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: {
        PATH: process.env.PATH,
        TARGET_REPO: repository,
        OPERATION: operation,
        NUMBER: "5",
        LABEL_EVENT_ID: "",
        GITHUB_EVENT_NAME: event,
      },
    }).status === 0
  );
}

const forwarded = [
  ["relomy/dk_dashboard", "implement"],
  ["relomy/dk_dashboard", "explore"],
  ["relomy/dk_dashboard", "review"],
  ["relomy/dk_results", "explore"],
] as const;

test("the workflow admits only the supported forwarded pairs", () => {
  for (const [repository, operation] of forwarded)
    assert.ok(accepts(repository, operation), `${repository} ${operation}`);
  for (const [repository, operation] of [
    ["relomy/dk_results", "implement"],
    ["relomy/dk_results", "review"],
    ["relomy/software_factory", "review"],
    ["elsewhere/dk_dashboard", "review"],
    ["relomy/dk_dashboard", "abandon"],
  ] as const)
    assert.ok(!accepts(repository, operation), `${repository} ${operation}`);
});

test("the workflow takes forwarded requests only from workflow dispatch", () => {
  for (const [repository, operation] of forwarded)
    assert.ok(!accepts(repository, operation, "pull_request_target"));
});

test("only the repository owner can start the factory job", () => {
  assert.ok(
    lines.some((line) =>
      line.includes("github.actor == github.repository_owner &&")
    )
  );
});
