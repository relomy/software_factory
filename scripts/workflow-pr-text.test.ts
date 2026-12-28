import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

// The pull request's title and body are checked by their own workflow, so that
// editing them does not rerun CI (docs/ci.md, Pull request text).
const directory = new URL("../.github/workflows/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, directory), "utf8");
const TEXT_WORKFLOW = "pr-text.yml";
const BODY_CHECK = /node scripts\/pr-issue-references\.ts/u;
const TITLE_CHECK = /ts-standard-commit-subject/u;

const pullRequestTypes = (workflow: string) =>
  workflow
    .match(/^ {2}pull_request:\n(?: {4}#.*\n)* {4}types: \[(.*)\]$/mu)?.[1]
    ?.split(", ");

// One list item per step, without the comment lines.
const steps = (workflow: string) =>
  workflow.replace(/^\s*#.*\n/gmu, "").split("\n      - ");

function step(pattern: RegExp) {
  const found = steps(read(TEXT_WORKFLOW)).find((text) => pattern.test(text));
  assert.ok(found, String(pattern));
  return found;
}

test("ci.yml does not run when only the title or body is edited", () => {
  assert.deepEqual(pullRequestTypes(read("ci.yml")), [
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
  ]);
});

test("the text workflow runs on every change to the title or body, and on pull requests only", () => {
  const workflow = read(TEXT_WORKFLOW);
  assert.deepEqual(pullRequestTypes(workflow), [
    "opened",
    "synchronize",
    "reopened",
    "edited",
    "ready_for_review",
  ]);
  assert.doesNotMatch(workflow, /^ {2}(push|workflow_dispatch|schedule):/mu);
  assert.match(
    workflow,
    /^ {4}if: \$\{\{ !github\.event\.pull_request\.draft \}\}$/mu,
  );
});

test("only the text workflow checks the title and body", () => {
  for (const check of [BODY_CHECK, TITLE_CHECK]) {
    const files = readdirSync(directory).filter((name) =>
      check.test(read(name)),
    );
    assert.deepEqual(files, [TEXT_WORKFLOW], String(check));
  }
});

test("the text workflow and CI do not cancel each other", () => {
  const group = (name: string) =>
    read(name).match(/^concurrency:\n {2}group: (.*)$/mu)?.[1];
  assert.equal(group(TEXT_WORKFLOW), "pr-text-${{ github.ref }}");
  assert.equal(group("ci.yml"), "ci-${{ github.workflow }}-${{ github.ref }}");
});

test("a failed title check or install does not hide the body result, or the reverse", () => {
  const workflow = read(TEXT_WORKFLOW);
  const install = workflow.indexOf("pnpm install");
  const title = workflow.indexOf("ts-standard-commit-subject");
  const body = workflow.indexOf("node scripts/pr-issue-references.ts");
  // The title comes first, so a bad body cannot skip it; the body runs whatever
  // happened before it, unless the run was cancelled.
  assert.ok(install !== -1 && install < title && title < body);
  assert.match(step(BODY_CHECK), /^ {8}if: \$\{\{ !cancelled\(\) \}\}$/mu);
  assert.match(step(TITLE_CHECK), /npx --no-install /u);
  assert.doesNotMatch(workflow, /continue-on-error/u);
});

test("the title and body stay untrusted, and the token read-only", () => {
  const workflow = read(TEXT_WORKFLOW);
  assert.match(
    step(TITLE_CHECK),
    /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}\n[\s\S]*run: npx --no-install ts-standard-commit-subject "\$PR_TITLE"/u,
  );
  for (const run of workflow.matchAll(/run: (\|\n(?: {10}.*\n)+|.*)/gu))
    assert.doesNotMatch(String(run[1]), /\$\{\{/u);
  assert.doesNotMatch(workflow, /: write\b|pull_request_target/u);
  for (const [, action] of workflow.matchAll(/uses: (\S+)/gu))
    assert.match(String(action), /@[0-9a-f]{40}$/u);
  // Only the title check needs a dependency, and only the root's.
  assert.doesNotMatch(workflow, /--dir coordinator/u);
});

test("ci.yml keeps no permission that only the text checks needed", () => {
  assert.doesNotMatch(read("ci.yml"), /^\s+(issues|pull-requests):/mu);
});
