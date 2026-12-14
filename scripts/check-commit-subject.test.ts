import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, "check-commit-subject.sh");
const hook = resolve(here, "..", ".husky", "commit-msg");

const check = (subject: string) =>
  spawnSync("sh", [script, subject], { encoding: "utf8" });

const good = [
  "feat(coordinator): add run lifecycle",
  "fix: decode git status output",
  "docs(prompts): record upstream template deviations (#31)",
  "chore(ci): drop stale workspace (#12) (#34)",
  "ci: add manual smoke workflow",
  "perf(test-runner): cache the node compile output",
  'Merge branch "main" into chore/x',
  "Merge pull request #5 from relomy/x",
  'Revert "feat: add thing"',
  "fixup! feat(coordinator): add thing",
  "squash! fix: repair thing",
  "amend! docs: reword thing",
];

const bad = [
  "Add npm run setup",
  "feat: Add npm run setup",
  "feat:missing space",
  "feature(coordinator): add thing",
  "fix(): add thing",
  "fix: add thing.",
  "fix: add thing. (#3)",
  "fix: ",
  "fix: add thing (#)",
  "fixup! Add thing",
];

for (const subject of good) {
  test(`accepts: ${subject}`, () => {
    assert.equal(check(subject).status, 0, check(subject).stderr);
  });
}

for (const subject of bad) {
  test(`rejects: ${subject}`, () => {
    const result = check(subject);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /type\(scope\): /);
  });
}

test("usage error without a subject", () => {
  assert.equal(spawnSync("sh", [script], { encoding: "utf8" }).status, 2);
});

test("husky commit-msg hook checks the first line of the message file", () => {
  const dir = mkdtempSync(join(tmpdir(), "commit-msg-"));
  const run = (message: string) => {
    const file = join(dir, "MSG");
    writeFileSync(file, message);
    chmodSync(file, 0o600);
    return spawnSync("sh", [hook, file], {
      cwd: resolve(here, ".."),
      encoding: "utf8",
    }).status;
  };
  assert.equal(run("fix: good subject\n\nAny body. Without a rule.\n"), 0);
  assert.notEqual(run("Bad subject\n\nfix: body line\n"), 0);
});
