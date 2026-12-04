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
function coordinatorScript(text: string) {
  const lines = text.split("\n");
  const start = lines.findIndex(
    (line) => line.trim() === "- name: Run the coordinator"
  );
  assert.notEqual(start, -1, "the Run the coordinator step is missing");
  const runAt = lines.findIndex(
    (line, index) => index > start && line.trim() === "run: |"
  );
  assert.notEqual(runAt, -1, "the coordinator step has no run block");
  const indent = lines[runAt]!.match(/^ */)![0].length + 2;
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== "" && line.match(/^ */)![0].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

const script = coordinatorScript(workflow);

// Runs the operation's case block from the coordinator script and returns the
// model variable it sets.
function modelFor(operation: string) {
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

// The Langfuse env file path is passed to the coordinator step only, the way the
// writer token file is, and wrapped around the coordinator command only when set.
function coordinatorCommandPrefixLines(langfuseEnvFile: string | undefined) {
  const begin = script.indexOf("langfuse_prefix=()");
  assert.notEqual(begin, -1, "the coordinator script has no langfuse prefix");
  const end = script.indexOf("\nfi", begin) + "\nfi".length;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (langfuseEnvFile !== undefined) env.LANGFUSE_ENV_FILE = langfuseEnvFile;
  const result = spawnSync(
    "bash",
    [
      "-c",
      `${script.slice(begin, end)}\nprintf '%s\\n' "\${langfuse_prefix[@]}"`,
    ],
    { encoding: "utf8", env }
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("the Langfuse env file variable reaches only the coordinator step", () => {
  assert.equal(
    workflow.match(/FACTORY_LANGFUSE_ENV_FILE/g)?.length,
    1,
    "the variable must appear once, in the coordinator step"
  );
  const stepAt = workflow.indexOf("- name: Run the coordinator");
  const nextAt = workflow.indexOf("- name: Summarize the outcome");
  const variableAt = workflow.indexOf("vars.FACTORY_LANGFUSE_ENV_FILE");
  assert.ok(stepAt < variableAt && variableAt < nextAt);
  assert.match(
    workflow,
    /LANGFUSE_ENV_FILE: \$\{\{ vars\.FACTORY_LANGFUSE_ENV_FILE \}\}/
  );
});

test("a set Langfuse env file wraps the coordinator with the loader", () => {
  assert.equal(
    coordinatorCommandPrefixLines("/synthetic/env"),
    "node\nscripts/with-langfuse-env.mjs\n/synthetic/env\n--\n"
  );
  assert.match(
    script,
    /"\$\{langfuse_prefix\[@\]\}" node coordinator\/cli\.ts/
  );
});

test("an unset or empty Langfuse env file leaves the command unchanged", () => {
  assert.equal(coordinatorCommandPrefixLines(undefined), "\n");
  assert.equal(coordinatorCommandPrefixLines(""), "\n");
});

test("the coordinator step never traces its shell or sources a file", () => {
  assert.doesNotMatch(script, /set -x|set -o xtrace|\bsource\b|^\s*\. /m);
});

test("label-triggered Review keeps the owner and request-label gates", () => {
  assert.match(workflow, /github\.actor == github\.repository_owner/);
  assert.match(workflow, /github\.event\.label\.name == 'agent:review'/);
  assert.match(script, /review\) command=review; target=--pr/);
});

function writerArgs(env: NodeJS.ProcessEnv) {
  const begin = script.indexOf("writer_args=()");
  const end = script.indexOf('if [ "$OPERATION" = implement ]', begin);
  assert.ok(begin >= 0 && end > begin);
  const probe = 'printf "%s\\n" "$repo" "${writer_args[@]}"';
  const { status, stdout, stderr } = spawnSync(
    "bash",
    ["-ec", script.slice(begin, end) + "\n" + probe],
    {
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: "/local", ...env },
      encoding: "utf8",
    }
  );
  assert.equal(status, 0, stderr);
  return stdout.trimEnd().split("\n");
}

const app = {
  APP_KEY_FILE: "/private key.pem",
  APP_CLIENT_ID: "Iv23fixtureclient",
  APP_SLUG: "fixture-app",
};
const appArgs = [
  "--unattended",
  "--writer-app-key-file",
  "/private key.pem",
  "--writer-app-client-id",
  "Iv23fixtureclient",
  "--writer-app-slug",
  "fixture-app",
];

test("every forwarded repository's request runs unattended as the App", () => {
  for (const [repository, checkout] of [
    ["relomy/dk_dashboard", "/dashboard"],
    ["relomy/dk_results", "/results"],
  ])
    assert.deepEqual(
      writerArgs({
        ...app,
        TARGET_REPO: repository,
        FORWARDED_CHECKOUT: checkout,
        GITHUB_EVENT_NAME: "workflow_dispatch",
      }),
      [checkout, ...appArgs]
    );
});

test("Software Factory's own label requests run unattended as the App", () => {
  for (const event of ["issues", "pull_request_target"])
    assert.deepEqual(writerArgs({ ...app, GITHUB_EVENT_NAME: event }), [
      "/local",
      ...appArgs,
    ]);
});

test("a local manual dispatch keeps attended writer selection", () => {
  assert.deepEqual(
    writerArgs({ ...app, GITHUB_EVENT_NAME: "workflow_dispatch" }),
    ["/local"]
  );
});

test("the coordinator step takes the App configuration from the repository variables and no writer token file", () => {
  for (const name of ["KEY_FILE", "CLIENT_ID", "SLUG"])
    assert.match(
      workflow,
      new RegExp(
        `\\n {10}APP_${name}: \\$\\{\\{ vars\\.FACTORY_APP_${name} \\}\\}\\n`,
        "u"
      )
    );
  assert.doesNotMatch(workflow, /TOKEN_FILE|token_file|--writer-token-file/u);
});

test("only label-triggered Review turns eligibility refusal into job success", () => {
  assert.match(
    script,
    /status.*-eq 4.*GITHUB_EVENT_NAME.*pull_request_target/s
  );
  assert.match(script, /exit 0/);
  assert.match(script, /exit "\$status"/);
});
