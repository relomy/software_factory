import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The "Validate the request" step of factory.yml is the first gate of a
// forwarded request (docs/ci.md, Forwarded requests). These tests run its shell.
// Whether a repository is served is decided after checkout by the receiver
// (scripts/forwarded-request.ts): the App mint and the `.factory.json` read.
const lines = readFileSync(
  fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)),
  "utf8",
).split("\n");
const workflow = lines.join("\n");

function validationScript() {
  const start = lines.findIndex(
    (line) => line.trim() === "- name: Validate the request",
  );
  const end = lines.findIndex(
    (line, index) => index > start && line.trim() === "- name: Check out main",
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
  event = "workflow_dispatch",
  labelEventId = "",
) {
  return (
    spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: {
        PATH: process.env.PATH,
        TARGET_REPO: repository,
        OPERATION: operation,
        NUMBER: "5",
        LABEL_EVENT_ID: labelEventId,
        GITHUB_EVENT_NAME: event,
      },
    }).status === 0
  );
}

// Requests from repositories the workflow never names, for every operation.
const forwarded = ["relomy/dk_dashboard", "relomy/nba_sheet"].flatMap(
  (repository) =>
    ["implement", "explore", "review"].map(
      (operation) => [repository, operation] as const,
    ),
);

function step(name: string) {
  return (
    workflow
      .split(new RegExp(`^ {6}- name: ${name}$`, "mu"))[1]
      ?.split(/^ {6}- name: /mu)[0] ?? ""
  );
}

test("the validation step checks the shape of a forwarded request, not the repository", () => {
  for (const [repository, operation] of forwarded) {
    assert.ok(accepts(repository, operation), `${repository} ${operation}`);
    assert.ok(accepts(repository, operation, "workflow_dispatch", "41"));
    assert.ok(!accepts(repository, operation, "workflow_dispatch", "0"));
  }
  assert.ok(!accepts("", "review", "workflow_dispatch", "41"));
  assert.ok(!accepts("relomy/dk_dashboard", "abandon"));
});

// A label here goes through factory-dispatch.yml to the receiver; starting this workflow too would handle it twice.
test("the workflow starts only by manual dispatch, never from a label", () => {
  const on = /^on:\n((?:(?: .*)?\n)+)/mu.exec(workflow)?.[1] ?? "";
  const events = [...on.matchAll(/^ {2}([\w-]+):/gmu)].map(
    ([, event]) => event,
  );
  assert.deepEqual(events, ["workflow_dispatch"]);
});

// The forwarder's events: `issues` and `pull_request_target`, and the `pull_request` it deliberately avoids.
test("the workflow takes forwarded requests only from workflow dispatch", () => {
  for (const [repository, operation] of forwarded)
    for (const event of ["issues", "pull_request", "pull_request_target"])
      assert.ok(!accepts(repository, operation, event), event);
});

test("the workflow names no forwarded repository or its variables", () => {
  assert.doesNotMatch(workflow, /relomy\/dk_/u);
  // Neither a per-repository checkout variable nor a writer token file is left to name.
  assert.doesNotMatch(workflow, /FACTORY_\w+_(?:CHECKOUT|WRITER_TOKEN_FILE)/u);
  assert.doesNotMatch(workflow, /writer-token-file|writer_token_file/u);
});

test("the forwarded-repo registry and its resolution step are gone", () => {
  assert.doesNotMatch(workflow, /Resolve the forwarded repository/u);
  assert.doesNotMatch(
    workflow,
    /forwarded-repos|steps\.resolved|toJSON\(vars\)/u,
  );
  for (const file of ["forwarded-repos.ts", "forwarded-repos.test.ts"])
    assert.ok(
      !existsSync(fileURLToPath(new URL(`./${file}`, import.meta.url))),
    );
});

test("the receiver step takes the App settings from the repository variables and hands the checkout to the coordinator", () => {
  const names = lines
    .map((line) => /^ {6}- name: (.*)$/u.exec(line)?.[1])
    .filter((name) => name !== undefined);
  const prepare = names.indexOf("Prepare the forwarded request");
  assert.ok(names.indexOf("Install dependencies") < prepare);
  assert.ok(prepare < names.indexOf("Run the coordinator"));
  const receiver = step("Prepare the forwarded request");
  assert.match(receiver, /id: forwarded/u);
  assert.match(receiver, /^ {10}node scripts\/forwarded-request\.ts$/mu);
  for (const name of ["KEY_FILE", "CLIENT_ID", "SLUG"])
    assert.match(
      receiver,
      new RegExp(
        `\\n {10}FORWARDED_APP_${name}: \\$\\{\\{ vars\\.FACTORY_APP_${name} \\}\\}\\n`,
        "u",
      ),
    );
  assert.match(
    step("Run the coordinator"),
    /FORWARDED_CHECKOUT: \$\{\{ steps\.forwarded\.outputs\.checkout \}\}/u,
  );
});

test("docs/ci.md has no forwarded operation table and names the standard checkout", () => {
  const ciDoc = readFileSync(
    fileURLToPath(new URL("../docs/ci.md", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(ciDoc, /^\| `relomy\/[^`]+`\s+\| `\w+`\s+\|/mu);
  assert.doesNotMatch(ciDoc, /forwarded-repos|registry/u);
  assert.ok(
    ciDoc.includes(
      "`~/.local/share/software-factory/checkouts/<owner>/<repo>`",
    ),
  );
});

test("only the repository owner can start the factory job", () => {
  assert.ok(
    lines.some((line) =>
      line.includes("github.actor == github.repository_owner &&"),
    ),
  );
});
