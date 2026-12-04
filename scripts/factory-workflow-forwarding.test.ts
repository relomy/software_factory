import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { forwardedRepos } from "./forwarded-repos.ts";

// The "Validate the request" step of factory.yml is the first gate of a
// forwarded request (docs/ci.md, Forwarded requests). These tests run its shell.
// Which repositories and operations may be forwarded is the registry's decision
// (scripts/forwarded-repos.ts), made after checkout.
const lines = readFileSync(
  fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)),
  "utf8"
).split("\n");
const workflow = lines.join("\n");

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
  event = "workflow_dispatch",
  labelEventId = ""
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

const forwarded = Object.entries(forwardedRepos).flatMap(
  ([repository, { operations }]) =>
    operations.map((operation) => [repository, operation] as const)
);

test("the validation step checks the shape of a forwarded request, not the pair", () => {
  for (const [repository, operation] of forwarded) {
    assert.ok(accepts(repository, operation), `${repository} ${operation}`);
    assert.ok(accepts(repository, operation, "workflow_dispatch", "41"));
    assert.ok(!accepts(repository, operation, "workflow_dispatch", "0"));
  }
  assert.ok(!accepts("", "review", "workflow_dispatch", "41"));
  assert.ok(!accepts("relomy/dk_dashboard", "abandon"));
});

// The forwarder's own events (`issues`, `pull_request`) and the workflow's own label trigger (`pull_request_target`).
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

test("the registry resolves the forwarded paths from main before they are used", () => {
  const names = lines
    .map((line) => /^ {6}- name: (.*)$/u.exec(line)?.[1])
    .filter((name) => name !== undefined);
  const resolve = names.indexOf("Resolve the forwarded repository");
  assert.ok(names.indexOf("Check out main") < resolve);
  assert.ok(resolve < names.indexOf("Prepare the forwarded request"));
  assert.ok(resolve < names.indexOf("Run the coordinator"));
  const resolveStep = workflow
    .split(/^ {6}- name: Resolve the forwarded repository$/mu)[1]
    ?.split(/^ {6}- name: /mu)[0];
  assert.match(resolveStep ?? "", /id: resolved/u);
  assert.match(resolveStep ?? "", /toJSON\(vars\)/u);
  assert.match(resolveStep ?? "", /node scripts\/forwarded-repos\.ts >> /u);
  assert.equal(workflow.match(/toJSON\(vars\)/gu)?.length, 1);
  // The receiver derives the standard checkout itself; only the coordinator step takes it from the registry step.
  assert.equal(
    workflow.match(/steps\.resolved\.outputs\.checkout/gu)?.length,
    1
  );
  const coordinatorStep = workflow
    .split(/^ {6}- name: Run the coordinator$/mu)[1]
    ?.split(/^ {6}- name: /mu)[0];
  assert.match(
    coordinatorStep ?? "",
    /FORWARDED_CHECKOUT: \$\{\{ steps\.resolved\.outputs\.checkout \}\}/u
  );
  for (const output of ["app_key_file", "app_client_id", "app_slug"])
    assert.equal(
      workflow.match(new RegExp(`steps\\.resolved\\.outputs\\.${output}`, "gu"))
        ?.length,
      1
    );
});

test("docs/ci.md lists exactly the registered pairs and variables", () => {
  const ciDoc = readFileSync(
    fileURLToPath(new URL("../docs/ci.md", import.meta.url)),
    "utf8"
  );
  const rows = (ciDoc.split("### Forwarded requests")[1] ?? "")
    .split("### Request labels")[0]
    ?.split("\n")
    .map((line) => /^\| `(relomy\/[^`]+)`\s+\| `(\w+)`\s+\|/u.exec(line))
    .filter((match) => match !== null)
    .map((match) => `${match[1]}:${match[2]}`);
  assert.deepEqual(
    rows,
    forwarded.map(([repository, operation]) => `${repository}:${operation}`)
  );
  assert.ok(
    ciDoc.includes("`~/.local/share/software-factory/checkouts/<owner>/<repo>`")
  );
});

test("only the repository owner can start the factory job", () => {
  assert.ok(
    lines.some((line) =>
      line.includes("github.actor == github.repository_owner &&")
    )
  );
});
