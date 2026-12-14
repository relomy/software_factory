// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../coordinator/cli.ts";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import { issueTaskId } from "../coordinator/issue-task.ts";
import {
  forwardedRequest,
  results,
  validFactoryJson,
} from "./forwarded-app-request-fixture.ts";

// The "Run the coordinator" step of factory.yml chooses no model: the
// coordinator does (docs/ci.md, Factory requests). These tests pin that, so a
// later edit cannot take the choice back into the workflow.
const workflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)),
  "utf8",
);

// The `run:` script of the coordinator step, with its indentation removed.
function coordinatorScript(text: string) {
  const lines = text.split("\n");
  const start = lines.findIndex(
    (line) => line.trim() === "- name: Run the coordinator",
  );
  assert.notEqual(start, -1, "the Run the coordinator step is missing");
  const runAt = lines.findIndex(
    (line, index) => index > start && line.trim() === "run: |",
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

// Runs the whole coordinator script with `node` replaced by a function that
// prints its arguments, so the result is the command the step would run.
function runCoordinatorStep(operation: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    "bash",
    ["-eo", "pipefail", "-c", `node() { printf '%s\\n' "$@"; }\n${script}`],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: "/runner home",
        GITHUB_WORKSPACE: "/local",
        OPERATION: operation,
        NUMBER: "7",
        ...env,
      },
    },
  );
}

// The provider, model and credential flags of that command, in order.
function modelFlags(operation: string, env: NodeJS.ProcessEnv = {}) {
  const { status, stdout, stderr } = runCoordinatorStep(operation, env);
  assert.equal(status, 0, stderr);
  const args = stdout.split("\n");
  return args.flatMap((arg, index) =>
    ["--provider", "--model", "--codex-home", "--claude-token-file"].includes(
      arg,
    )
      ? [arg, args[index + 1]]
      : [],
  );
}

const credentialFlags = [
  "--codex-home",
  "/runner home/.local/share/software-factory/codex-home",
  "--claude-token-file",
  "/private dir/token",
];

test("the coordinator command names no model and passes both credentials, whatever the operation", () => {
  for (const operation of ["implement", "explore", "review"])
    assert.deepEqual(
      modelFlags(operation, { CLAUDE_TOKEN_FILE: "/private dir/token" }),
      credentialFlags,
    );
});

test("without the token file variable the command passes only the Codex home", () => {
  // The coordinator, not the workflow, refuses a Claude selection that has no token file.
  for (const operation of ["implement", "explore", "review"])
    for (const env of [{}, { CLAUDE_TOKEN_FILE: "" }])
      assert.deepEqual(modelFlags(operation, env), credentialFlags.slice(0, 2));
});

test("the coordinator step takes the Claude token file path from the repository variable", () => {
  assert.match(
    workflow,
    /\n {10}CLAUDE_TOKEN_FILE: \$\{\{ vars\.FACTORY_CLAUDE_TOKEN_FILE \}\}\n/u,
  );
});

// The Langfuse env file path is passed to the coordinator step only, the way the
// App key file path is, and wrapped around the coordinator command only when set.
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
    { encoding: "utf8", env },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("the Langfuse env file variable reaches only the coordinator step", () => {
  assert.equal(
    workflow.match(/FACTORY_LANGFUSE_ENV_FILE/g)?.length,
    1,
    "the variable must appear once, in the coordinator step",
  );
  const stepAt = workflow.indexOf("- name: Run the coordinator");
  const nextAt = workflow.indexOf("- name: Summarize the outcome");
  const variableAt = workflow.indexOf("vars.FACTORY_LANGFUSE_ENV_FILE");
  assert.ok(stepAt < variableAt && variableAt < nextAt);
  assert.match(
    workflow,
    /LANGFUSE_ENV_FILE: \$\{\{ vars\.FACTORY_LANGFUSE_ENV_FILE \}\}/,
  );
});

test("a set Langfuse env file wraps the coordinator with the loader", () => {
  assert.equal(
    coordinatorCommandPrefixLines("/synthetic/env"),
    "node\nscripts/with-langfuse-env.mjs\n/synthetic/env\n--\n",
  );
  assert.match(
    script,
    /"\$\{langfuse_prefix\[@\]\}" node coordinator\/cli\.ts/,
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
    },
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
      [checkout, ...appArgs],
    );
});

test("Software Factory's own label requests run unattended as the App", () => {
  for (const event of ["issues", "pull_request_target"])
    assert.deepEqual(writerArgs({ ...app, GITHUB_EVENT_NAME: event }), [
      "/local",
      ...appArgs,
    ]);
});

test("a local manual dispatch runs unattended as the App", () => {
  assert.deepEqual(
    writerArgs({ ...app, GITHUB_EVENT_NAME: "workflow_dispatch" }),
    ["/local", ...appArgs],
  );
});

test("the coordinator step takes the App configuration from the repository variables and no writer token file", () => {
  for (const name of ["KEY_FILE", "CLIENT_ID", "SLUG"])
    assert.match(
      workflow,
      new RegExp(
        `\\n {10}APP_${name}: \\$\\{\\{ vars\\.FACTORY_APP_${name} \\}\\}\\n`,
        "u",
      ),
    );
  assert.doesNotMatch(workflow, /writer[-_]token/iu);
});

test("only label-triggered Review turns eligibility refusal into job success", () => {
  assert.match(
    script,
    /status.*-eq 4.*GITHUB_EVENT_NAME.*pull_request_target/s,
  );
  assert.match(script, /exit 0/);
  assert.match(script, /exit "\$status"/);
});

// A forwarded request: the receiver prepares the checkout, then the coordinator step's own command runs against it,
// with the production issue reader and its author check.
for (const [association, trusted] of [
  ["OWNER", true],
  ["NONE", false],
] as const)
  test(`a forwarded request's ${trusted ? "trusted" : "untrusted"} author ${trusted ? "selects the model in the footer" : "selects nothing"}`, async (t) => {
    const {
      app: github,
      keyFile,
      run,
      checkout,
      home,
      endpoint,
    } = await forwardedRequest(t, {
      operation: "implement",
      origin: null,
      upstream: { factoryJson: validFactoryJson },
    });
    assert.equal(await run(), true);
    const step = runCoordinatorStep("implement", {
      HOME: home,
      NUMBER: "5",
      TARGET_REPO: results,
      FORWARDED_CHECKOUT: checkout,
      CLAUDE_TOKEN_FILE: join(home, "claude-token"),
      APP_KEY_FILE: keyFile,
      APP_CLIENT_ID: github.clientId,
      APP_SLUG: github.slug,
    });
    assert.equal(step.status, 0, step.stderr);
    const [cli, ...args] = step.stdout.trimEnd().split("\n");
    assert.equal(cli, "coordinator/cli.ts");

    const selections: unknown[] = [];
    t.mock.method(console, "log", () => {});
    const request = main(args, {
      fetch: github.fetch,
      gh: async (argv) => {
        if (argv.length === 2 && argv[1] === endpoint)
          return JSON.stringify({
            title: "Task",
            body: "Model: `codex/gpt-6.1-terra`",
            html_url: `https://github.com/${results}/issues/5`,
            user: { login: "someone" },
            author_association: association,
          });
        if (argv.includes("POST")) return JSON.stringify({ id: 11 });
        return "[[]]";
      },
      createPhaseRunner: async (options) => {
        selections.push(options.modelSelection);
        return {
          run: async () => ({ result: "question", questions: ["Proceed?"] }),
        };
      },
    });
    if (!trusted) {
      await assert.rejects(request, /not an owner, a collaborator/u);
      assert.deepEqual(selections, []);
      return;
    }
    assert.equal(await request, 3);
    const selection = { provider: "codex", model: "gpt-6.1-terra" };
    assert.deepEqual(selections, [selection]);
    const record = `${issueTaskId(results.replace("/", "-"), 5)}.json`;
    const saved = JSON.parse(
      await readFile(join(defaultStateDirectory(), record), "utf8"),
    ) as { executionConfig: Record<string, unknown> };
    assert.equal(saved.executionConfig.modelSelectionSource, "request footer");
  });
