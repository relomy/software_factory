// The canonical forwarder template (`scripts/onboard/factory-dispatch.yml`), which `npm run onboard` copies into a
// Source repository, and its description in docs/ci.md, which must agree with it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");
const template = read("onboard/factory-dispatch.yml");
const ciDoc = read("../docs/ci.md");

// What the template forwards: one row per request label, with the event that carries it and the operation it asks
// for, read from the job's `if` and the script's label map.
function forwardedRows() {
  const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/mu.exec(template)?.[1] ?? "";
  const operations = new Map(
    [...template.matchAll(/'(agent:[\w-]+)': '(\w+)'/gu)].map(
      ([, label, operation]) => [label, operation]
    )
  );
  return condition
    .split("github.event_name == '")
    .slice(1)
    .flatMap((branch) => {
      const event = branch.slice(0, branch.indexOf("'"));
      return [...branch.matchAll(/label\.name == '([^']+)'/gu)].map(
        ([, label]) => `${event} ${label} ${operations.get(label ?? "")}`
      );
    })
    .toSorted();
}

function docSection(heading: string) {
  const section = ciDoc
    .split(new RegExp(`^#{3,4} ${heading}$`, "mu"))[1]
    ?.split(/^#{2,4} /mu)[0];
  assert.ok(section, `docs/ci.md has no ${heading} section`);
  return section;
}

test("the template forwards on pull_request_target, for this repository", () => {
  assert.match(template, /^on:\n {2}issues:\n {4}types: \[labeled\]\n/mu);
  assert.match(
    template,
    /^ {2}pull_request_target:\n {4}types: \[labeled\]\n/mu
  );
  assert.doesNotMatch(template, /^ {2}pull_request:/mu);
  assert.match(template, /^permissions: \{\}$/mu);
  assert.match(
    template,
    /target_repo: `\$\{context\.repo\.owner\}\/\$\{context\.repo\.repo\}`/u,
    "the target repository comes from the repository, not a literal"
  );
  assert.deepEqual(forwardedRows(), [
    "issues agent:explore explore",
    "issues agent:implement implement",
    "pull_request_target agent:review review",
  ]);
});

test("the template dispatches factory_ops' factory.yml, the receiver", () => {
  assert.deepEqual(template.match(/https:\/\/api\.github\.com\/[^']+/gu), [
    "https://api.github.com/repos/relomy/factory_ops/actions/workflows/factory.yml/dispatches",
  ]);
});

test("docs/ci.md's forwarder description agrees with the template", () => {
  const section = docSection("Forwarder");
  const rows = section
    .split("\n")
    .map((line) => /^\| `(\w+)`\s+\| `([\w:-]+)`\s+\| `(\w+)`\s+\|/u.exec(line))
    .filter((match) => match !== null)
    .map(([, event, label, operation]) => `${event} ${label} ${operation}`)
    .toSorted();
  assert.deepEqual(rows, forwardedRows());
  assert.ok(section.includes("`scripts/onboard/factory-dispatch.yml`"));
  const secret = /secrets\.(\w+)/u.exec(template)?.[1];
  const dispatch = /actions\/workflows\/([\w.-]+)\/dispatches/u.exec(
    template
  )?.[1];
  const ref = /ref: '(\w+)'/u.exec(template)?.[1];
  assert.ok(secret && dispatch && ref);
  // Prose wraps, so phrases are matched with whitespace runs as single spaces.
  const prose = section.replace(/\s+/gu, " ");
  assert.ok(
    prose.includes("The forwarder uses `pull_request_target`"),
    "says the forwarder uses pull_request_target"
  );
  assert.match(
    prose,
    /public repository.*blocks `pull_request_target` by default.*repository Actions policy that allows `pull_request_target`/u,
    "says a public source repository needs an Actions policy"
  );
  assert.ok(
    prose.includes(
      "Scope the policy's workflow path to `.github/workflows/factory-dispatch.yml` alone"
    ),
    "says to scope the Actions policy to the forwarder"
  );
  assert.ok(prose.includes(`\`${secret}\``), `names ${secret}`);
  assert.ok(prose.includes(`\`${dispatch}\``), `names ${dispatch}`);
  assert.ok(prose.includes(`\`${ref}\``), `names the ref ${ref}`);
  assert.equal(
    template.includes("github.event.sender.login == github.repository_owner"),
    prose.includes("sender is the repository owner"),
    "the owner gate is described exactly when the template has it"
  );
  assert.equal(
    template.includes(
      "github.event.pull_request.head.repo.full_name == github.repository"
    ),
    prose.includes("same-repository head"),
    "the head check is described exactly when the template has it"
  );
});

test("docs/ci.md names the repository the template dispatches", () => {
  const repository = /api\.github\.com\/repos\/([\w-]+\/[\w-]+)\//u.exec(
    template
  )?.[1];
  assert.ok(repository);
  for (const heading of ["Forwarded requests", "Forwarder", "Dispatch token"])
    assert.ok(
      docSection(heading).includes(`\`${repository}\``),
      `${heading} names ${repository}`
    );
});
