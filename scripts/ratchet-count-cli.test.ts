// The merge-base count check through the ratchet-cli front end, against real
// repositories: default, scoped, staged and committed comparisons, renames,
// and the modes that must not change (init, report, shrink).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

function ok(result: { status: number | null; stderr: string }) {
  assert.equal(result.status, 0, result.stderr);
}

const root = join(import.meta.dirname, "..");
const allowance = "scripts/ratchet-allowance.json";
const rule = "eslint(max-lines)";
// The copied portability plugin is tracked JavaScript, so it keeps its entry.
const portability = {
  "scripts/test-portability.mjs": { "typescript-only": 1 },
};
const entries = (files: Record<string, Record<string, number>>) =>
  JSON.stringify({ ...portability, ...files });
const listed = entries({ "big.ts": { [rule]: 1 } });

// Comment lines count toward max-lines, and break no other rule.
const lines = (n: number, tag = "line") => `// ${tag}\n`.repeat(n);
const grew = (from: number, to: number, file = "big.ts") =>
  new RegExp(
    `${file}:1:1: ${rule.replace(/[()]/g, "\\$&")}: grew from ${from} to ${to} lines`
  );

// A repository whose base commit lists `big.ts` (301 lines) in the Allowance
// and which origin/main points at, so the default check compares with it.
function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ratchet-count-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8" }
    ).trim();
  const write = (path: string, content: string) =>
    writeFileSync(join(cwd, path), content);
  mkdirSync(join(cwd, "scripts"));
  for (const path of [
    ".oxlintrc.json",
    "package.json",
    "scripts/package.json",
    "scripts/test-portability.mjs",
    "scripts/ratchet-cli.ts",
    "scripts/ratchet.ts",
    "scripts/ratchet-base-allowance.ts",
    "scripts/ratchet-oxlint.ts",
    "scripts/ratchet-hints.ts",
    "scripts/ratchet-typescript.ts",
    "scripts/ratchet-count-rules.ts",
  ]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"));
  git("init", "-q", "--initial-branch=main");
  write(allowance, listed);
  write("big.ts", lines(301));
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["scripts/ratchet-cli.ts", ...args], {
      cwd,
      encoding: "utf8",
    });
  return { cwd, git, write, run, base: git("rev-parse", "HEAD") };
}

test("default lint fails a listed file that grew past the merge-base and passes it at or under", (t) => {
  const { git, write, run } = fixture(t);
  ok(run());
  write("big.ts", lines(302));
  const over = run();
  assert.equal(over.status, 1, over.stderr);
  assert.match(over.stderr, grew(301, 302));
  assert.match(over.stderr, /ratchet hint: .*merge-base count/);
  git("commit", "-qam", "grow");
  assert.equal(run().status, 1);
  write("big.ts", lines(301, "other"));
  git("commit", "-qam", "back to the base length");
  ok(run());
  write("big.ts", lines(300));
  ok(run());
});

test("a file list checks the listed files' growth", (t) => {
  const { write, run } = fixture(t);
  write("big.ts", lines(302));
  const scoped = run("big.ts");
  assert.equal(scoped.status, 1, scoped.stderr);
  assert.match(scoped.stderr, grew(301, 302));
  write("other.ts", lines(5));
  ok(run("other.ts"));
});

test("committed comparison fails growth against the pull request base", (t) => {
  const { git, write, run, base } = fixture(t);
  write("big.ts", lines(302));
  git("commit", "-qam", "grow");
  const over = run("--committed", base);
  assert.equal(over.status, 1, over.stderr);
  assert.match(over.stderr, grew(301, 302));
  write("big.ts", lines(301, "other"));
  git("commit", "-qam", "back to the base length");
  ok(run("--committed", base));
  write("big.ts", lines(200));
  git("commit", "-qam", "reduce");
  ok(run("--committed", base));
});

test("committed comparison compares the committed file, not the worktree", (t) => {
  const { git, write, run, base } = fixture(t);
  write("big.ts", lines(302));
  git("commit", "-qam", "grow");
  write("big.ts", lines(301));
  assert.equal(run("--committed", base).status, 1);
});

test("staged comparison reads the index, so partially staged files use the staged content", (t) => {
  const { git, write, run } = fixture(t);
  write("big.ts", lines(302));
  git("add", "big.ts");
  write("big.ts", lines(301));
  const stagedGrowth = run("--staged");
  assert.equal(stagedGrowth.status, 1, stagedGrowth.stderr);
  assert.match(stagedGrowth.stderr, grew(301, 302));
  git("reset", "-q", "big.ts");
  git("checkout", "--", "big.ts");
  write("big.ts", lines(300));
  git("add", "big.ts");
  write("big.ts", lines(999));
  ok(run("--staged"));
});

test("an allowance-only edit passes, and a new entry for an unlisted file fails", (t) => {
  const { git, write, run } = fixture(t);
  write(allowance, entries({ "big.ts": { [rule]: 1 } }));
  git("add", allowance);
  ok(run("--staged"));
  write("other.ts", lines(400));
  git("add", "other.ts");
  write(
    allowance,
    entries({ "big.ts": { [rule]: 1 }, "other.ts": { [rule]: 1 } })
  );
  git("add", allowance);
  const result = run("--staged");
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /other\.ts:1:1: eslint\(max-lines\): allowance grew/
  );
});

test("a renamed file is compared with its pre-move content and carries its entry", (t) => {
  const { git, write, run } = fixture(t);
  git("mv", "big.ts", "moved.ts");
  const transfer = run("--transfer", "big.ts", "moved.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  git("add", allowance);
  ok(run("--staged"));
  ok(run());
  write("moved.ts", lines(302));
  git("add", "moved.ts");
  const staged = run("--staged");
  assert.equal(staged.status, 1, staged.stderr);
  assert.match(staged.stderr, grew(301, 302, "moved.ts"));
  git("commit", "-qm", "move and grow");
  const committed = run("--committed", "origin/main");
  assert.equal(committed.status, 1, committed.stderr);
  assert.match(committed.stderr, grew(301, 302, "moved.ts"));
});

test("a rename below the similarity threshold has no base content and gets no free pass", (t) => {
  const { git, write, run } = fixture(t);
  git("rm", "-q", "big.ts");
  write("moved.ts", lines(400, "unrelated"));
  git("add", "moved.ts");
  write(allowance, entries({ "moved.ts": { [rule]: 1 } }));
  git("add", allowance);
  const staged = run("--staged");
  assert.equal(staged.status, 1, staged.stderr);
  assert.match(
    staged.stderr,
    /moved\.ts:1:1: eslint\(max-lines\): allowance grew/
  );
  assert.doesNotMatch(staged.stderr, /grew from \d+ to \d+ lines/);
});

test("a new file with an entry fails the Allowance growth guard", (t) => {
  const { git, write, run } = fixture(t);
  write("new.ts", lines(301));
  write(
    allowance,
    entries({ "big.ts": { [rule]: 1 }, "new.ts": { [rule]: 1 } })
  );
  git("add", "new.ts", allowance);
  const result = run("--staged");
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /new\.ts:1:1: eslint\(max-lines\): allowance grew/
  );
});

test("a deleted file and a graduated file leave through the obsolete-entry removal", (t) => {
  const { cwd, git, write, run } = fixture(t);
  git("rm", "-q", "big.ts");
  ok(run("--staged"));
  ok(run());
  git("reset", "-q", "--hard");
  write("big.ts", lines(250));
  ok(run());
  const shrink = run("--shrink");
  assert.equal(shrink.status, 0, shrink.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(join(cwd, allowance), "utf8")),
    portability
  );
});

test("init seeds a count-valued entry as 1 and report keeps the diagnostic counts", (t) => {
  const { cwd, write, run } = fixture(t);
  write("big.ts", lines(500));
  write("other.ts", lines(301));
  const init = run("--init");
  assert.equal(init.status, 0, init.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, allowance), "utf8")), {
    ...portability,
    "big.ts": { [rule]: 1 },
    "other.ts": { [rule]: 1 },
  });
  const report = run("--report");
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout).rules[rule], {
    files: 2,
    violations: 2,
  });
});

test("the ratchet fails closed when the merge-base cannot be found", (t) => {
  const { git, write, run } = fixture(t);
  git("checkout", "-q", "--orphan", "unrelated");
  write("big.ts", lines(400));
  git("add", "-A");
  git("commit", "-qm", "unrelated history");
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /cannot find a merge-base/);
});

test("the count limit equals the max-lines limit in .oxlintrc.json", async () => {
  const { countRules } = await import("./ratchet-count-rules.ts");
  const config = readFileSync(join(root, ".oxlintrc.json"), "utf8");
  const limit = /"eslint\/max-lines":\s*\["error",\s*\{\s*"max":\s*(\d+)/.exec(
    config
  );
  assert.equal(countRules[rule]?.limit, Number(limit?.[1]));
});
