// The canonical forwarder template (`scripts/onboard/factory-dispatch.yml`), which `npm run onboard` copies into a
// Source repository, and its description in docs/forwarder.md, which must agree with it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dispatchTarget } from "./onboard-forwarder-fixture.ts";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");
const template = read("onboard/factory-dispatch.yml");
const docs = {
  "docs/forwarded-requests.md": read("../docs/forwarded-requests.md"),
  "docs/forwarder.md": read("../docs/forwarder.md"),
  "docs/dispatch-token.md": read("../docs/dispatch-token.md"),
};

// What the template forwards: one row per request label, with the event that carries it and the operation it asks
// for, read from the job's `if` and the script's label map.
function forwardedRows() {
  const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/mu.exec(template)?.[1] ?? "";
  const operations = new Map(
    [...template.matchAll(/'(agent:[\w-]+)': '([\w-]+)'/gu)].map(
      ([, label, operation]) => [label, operation],
    ),
  );
  return condition
    .split("github.event_name == '")
    .slice(1)
    .flatMap((branch) => {
      const event = branch.slice(0, branch.indexOf("'"));
      return [...branch.matchAll(/label\.name == '([^']+)'/gu)].map(
        ([, label]) => `${event} ${label} ${operations.get(label ?? "")}`,
      );
    })
    .toSorted();
}

// Every `runs-on` line of a workflow, whole, so a test can pin it exactly.
const runsOn = (workflow: string) => workflow.match(/^ *runs-on:.*$/gmu) ?? [];

// The text under a heading line, given with its `#`s so that only that level matches.
function docSection(file: keyof typeof docs, heading: string) {
  const lines = docs[file].split("\n");
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `${file} has no "${heading}" heading`);
  const body = lines.slice(start + 1).join("\n");
  return body.split(/^#{2,4} /mu)[0] ?? "";
}

test("the template forwards on pull_request_target, for this repository", () => {
  assert.match(template, /^on:\n {2}issues:\n {4}types: \[labeled\]\n/mu);
  assert.match(
    template,
    /^ {2}pull_request_target:\n {4}types: \[labeled\]\n/mu,
  );
  assert.doesNotMatch(template, /^ {2}pull_request:/mu);
  assert.match(template, /^permissions: \{\}$/mu);
  assert.match(
    template,
    /target_repo: `\$\{context\.repo\.owner\}\/\$\{context\.repo\.repo\}`/u,
    "the target repository comes from the repository, not a literal",
  );
  assert.deepEqual(forwardedRows(), [
    "issues agent:explore explore",
    "issues agent:implement implement",
    "pull_request_target agent:review review",
    "pull_request_target agent:update-branch update-branch",
  ]);
  // Both pull request labels sit behind the same owner and same-repository checks; an issue label never maps to it.
  const pullRequestBranch = template.slice(
    template.indexOf("github.event_name == 'pull_request_target'"),
    template.indexOf("runs-on:"),
  );
  assert.match(
    pullRequestBranch,
    /head\.repo\.full_name == github\.repository &&[\s\S]*agent:review[\s\S]*agent:update-branch/u,
  );
  assert.match(
    template,
    /github\.event\.sender\.login == github\.repository_owner &&/u,
  );
});

test("this repository's own forwarder is a byte copy of the template", () => {
  assert.equal(read("../.github/workflows/factory-dispatch.yml"), template);
});

test("the template dispatches factory_ops' factory.yml, the receiver", () => {
  assert.equal(dispatchTarget(template), "relomy/factory_ops");
});

test("the template's runner comes from a repository variable, hosted when unset", () => {
  assert.deepEqual(runsOn(template), [
    "    runs-on: ${{ fromJSON(vars.FACTORY_FORWARDER_RUNS_ON || '[\"ubuntu-latest\"]') }}",
  ]);
});

// Every copy is identical, a public repository's included, so the template itself must name no runner of ours.
test("the template names no self-hosted label and no CI_RUNNER_MODE", () => {
  assert.doesNotMatch(template, /self-hosted|CI_RUNNER_MODE/iu);
});

test("docs/forwarder.md's description agrees with the template", () => {
  const section = docSection("docs/forwarder.md", "# Forwarder");
  const rows = section
    .split("\n")
    .map((line) =>
      /^\| `(\w+)`\s+\| `([\w:-]+)`\s+\| `([\w-]+)`\s+\|/u.exec(line),
    )
    .filter((match) => match !== null)
    .map(([, event, label, operation]) => `${event} ${label} ${operation}`)
    .toSorted();
  assert.deepEqual(rows, forwardedRows());
  assert.ok(section.includes("`scripts/onboard/factory-dispatch.yml`"));
  const secret = /secrets\.(\w+)/u.exec(template)?.[1];
  const dispatch = /actions\/workflows\/([\w.-]+)\/dispatches/u.exec(
    template,
  )?.[1];
  const ref = /ref: '(\w+)'/u.exec(template)?.[1];
  assert.ok(secret && dispatch && ref);
  // Prose wraps, so phrases are matched with whitespace runs as single spaces.
  const prose = section.replace(/\s+/gu, " ");
  assert.ok(
    prose.includes("The forwarder uses `pull_request_target`"),
    "says the forwarder uses pull_request_target",
  );
  assert.match(
    prose,
    /public repository.*blocks `pull_request_target` by default.*repository Actions policy that allows `pull_request_target`/u,
    "says a public source repository needs an Actions policy",
  );
  assert.ok(
    prose.includes(
      "Scope the policy's workflow path to `.github/workflows/factory-dispatch.yml` alone",
    ),
    "says to scope the Actions policy to the forwarder",
  );
  const runnerVariable = /vars\.(\w+)/u.exec(runsOn(template).join())?.[1];
  assert.ok(runnerVariable, "the template's runner reads a variable");
  assert.ok(prose.includes(`\`${runnerVariable}\``), `names ${runnerVariable}`);
  assert.ok(prose.includes(`\`${secret}\``), `names ${secret}`);
  assert.ok(prose.includes(`\`${dispatch}\``), `names ${dispatch}`);
  assert.ok(prose.includes(`\`${ref}\``), `names the ref ${ref}`);
  assert.equal(
    template.includes("github.event.sender.login == github.repository_owner"),
    prose.includes("sender is the repository owner"),
    "the owner gate is described exactly when the template has it",
  );
  assert.equal(
    template.includes(
      "github.event.pull_request.head.repo.full_name == github.repository",
    ),
    prose.includes("same-repository head"),
    "the head check is described exactly when the template has it",
  );
});

// Mentions of Software Factory in those sections that do not name it as the destination or the receiver.
const NOT_THE_RECEIVER = [
  // The code the receiver runs, which the `refresh` token fetches.
  "the factory user's `software_factory` checkout",
];

test("the forwarding docs name the repository the template dispatches, and not Software Factory", () => {
  const repository = dispatchTarget(template);
  const stale = (
    [
      ["docs/forwarded-requests.md", "# Forwarded requests"],
      ["docs/forwarder.md", "# Forwarder"],
      ["docs/dispatch-token.md", "# Dispatch token"],
    ] as const
  ).flatMap(([file, heading]) => {
    let prose = docSection(file, heading).replace(/\s+/gu, " ");
    assert.ok(
      prose.includes(`\`${repository}\``),
      `${file} names ${repository}`,
    );
    for (const phrase of NOT_THE_RECEIVER) prose = prose.replaceAll(phrase, "");
    return [...prose.matchAll(/.{0,40}software[ _]factory.{0,20}/giu)].map(
      ([excerpt]) => `${file}: ${excerpt}`,
    );
  });
  assert.deepEqual(stale, []);
});
