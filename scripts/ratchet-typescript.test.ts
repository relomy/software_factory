import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const root = join(import.meta.dirname, "..");
const allowance = "scripts/ratchet-allowance.json";
const rule = "typescript-only";
const reviewed = "1c10d626678b760b9bd3b8a35920d229b9c9c797";
const prePilot = "877d6ddcf073de9ad86a747b46217f0aedc1a91c";
const inventoryHistory = ["log", "--format=%H", "--diff-filter=A", "--"];

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ratchet-typescript-"));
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
    ".lintstagedrc",
    "package.json",
    "scripts/package.json",
    "scripts/test-portability.mjs",
    ...readdirSync(join(root, "scripts"))
      .filter((name) => /^ratchet(-[a-z-]+)?\.ts$/.test(name))
      .map((name) => `scripts/${name}`),
  ]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"));
  git("init", "-q", "--initial-branch=main");
  write(allowance, "{}\n");
  git("add", allowance);
  git("commit", "-qm", "base");
  const command = (file: string, ...args: string[]) =>
    spawnSync(file, args, { cwd, encoding: "utf8" });
  const run = (...args: string[]) =>
    command(process.execPath, "scripts/ratchet-cli.ts", ...args);
  const hook = () => command("sh", join(root, ".husky/pre-commit"));
  return { cwd, git, run, hook, write };
}

test("staged lint rejects a JavaScript addition even if it is absent from the worktree", (t) => {
  const { cwd, git, run, write } = fixture(t);
  write("new.cjs", "module.exports = 1;\n");
  git("add", "new.cjs");
  rmSync(join(cwd, "new.cjs"));
  const result = run("--staged");
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(`new\\.cjs:1:1: ${rule}:.*TypeScript`)
  );
});

test("intent-to-add paths enter the inventory only when staged", (t) => {
  const { git, run, write } = fixture(t);
  write("new.js", "");
  git("add", "-N", "new.js");
  const placeholder = run("--staged");
  assert.equal(placeholder.status, 0, placeholder.stderr);
  assert.deepEqual(JSON.parse(run("--report").stdout).rules[rule].paths, []);
  git("add", "new.js");
  const staged = run("--staged");
  assert.equal(staged.status, 1, staged.stderr);
  assert.match(staged.stderr, /new\.js:.*Use TypeScript/);
});

test("default lint detects committed TypeScript allowance growth against origin/main", (t) => {
  const { git, run, write } = fixture(t);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("new.js", "export const value = 1;\n");
  write(allowance, JSON.stringify({ "new.js": { [rule]: 1 } }));
  git("add", "new.js", allowance);
  git("commit", "-qm", "grow allowance");
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /new\.js:1:1: typescript-only: allowance grew/);
});

test("committed lint detects allowance growth against the previous push tip even when origin/main is current", (t) => {
  const { git, run, write } = fixture(t);
  const previousTip = git("rev-parse", "HEAD");
  write("new.js", "export const value = 1;\n");
  write(allowance, JSON.stringify({ "new.js": { [rule]: 1 } }));
  git("add", "new.js", allowance);
  git("commit", "-qm", "add new JavaScript and allowance");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("rm", "new.js");
  write(allowance, "{}\n");
  const result = run("--committed", previousTip);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /new\.js:1:1: typescript-only: allowance grew/);
});

test("the exact seed activates once across a README-only base advance", (t) => {
  const { git, run, write } = fixture(t);
  const pinExists =
    spawnSync("git", ["cat-file", "-e", reviewed], { cwd: root }).status === 0;
  const inventory = pinExists
    ? reviewed
    : execFileSync(
        "git",
        [...inventoryHistory, "scripts/ratchet-typescript.ts"],
        {
          cwd: root,
          encoding: "utf8",
        }
      )
        .trim()
        .split("\n")
        .at(-1)!;
  git("fetch", "-q", root, inventory);
  git("reset", "--mixed", prePilot);
  write("README.md", "Updated README\n");
  git("add", "README.md");
  git("commit", "-qm", "advance the base");
  const advanced = git("rev-parse", "HEAD");
  const seed = JSON.parse(git("show", `${inventory}:${allowance}`));
  // Only the TypeScript rule seeds; max-lines entries would compare file lengths across the fabricated base.
  for (const rules of Object.values<Record<string, number>>(seed))
    for (const id of Object.keys(rules)) if (id !== rule) delete rules[id];
  const paths = git("ls-tree", "-rz", "--name-only", inventory).split("\0");
  for (const path of paths) {
    if (/\.(?:js|mjs|cjs|jsx)$/.test(path)) (seed[path] ??= {})[rule] = 1;
  }
  git("reset", "--mixed", pinExists ? reviewed : prePilot);
  git("read-tree", inventory);
  write(allowance, JSON.stringify({ ...seed, "extra.js": { [rule]: 1 } }));
  write("extra.js", "export const value = 1;\n");
  git("add", allowance, "extra.js");
  const rejected = run("--staged");
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /extra\.js:.*allowance grew/);
  git("rm", "-f", "extra.js");
  write(allowance, JSON.stringify(seed));
  git("add", allowance);
  assert.equal(run("--staged").status, 0);
  git("commit", "-qm", "activate the TypeScript ratchet");
  assert.equal(run("--committed", advanced).status, 0);
  git("update-ref", "refs/remotes/origin/main", advanced);
  assert.equal(run().status, 0);
  git("commit", "--allow-empty", "-qm", "another commit");
  const replay = run("--committed", prePilot);
  assert.equal(replay.status, 1, replay.stderr);
  assert.match(replay.stderr, /typescript-only: allowance grew/);
  git("reset", "--soft", advanced);
  const escaped = rule.replace("only", "\\u006fnly");
  write(allowance, JSON.stringify(seed).replaceAll(rule, escaped));
  git("add", "README.md", allowance);
  assert.equal(run("--staged").status, 0);
  git("commit", "-qm", "squash the pilot and rollout");
  assert.equal(run("--committed", advanced).status, 0);
  write(allowance, "{}\n");
  git("commit", "-qm", "remove the seed", allowance);
  write(allowance, JSON.stringify(seed));
  git("add", allowance);
  const reactivation = run("--staged");
  assert.equal(reactivation.status, 1, reactivation.stderr);
  assert.match(reactivation.stderr, /typescript-only: allowance grew/);
});

test("pre-commit checks an Allowance-only change from the index", (t) => {
  const { git, write, hook } = fixture(t);
  write("old.mjs", "export const value = 1;\n");
  write(allowance, JSON.stringify({ "old.mjs": { [rule]: 1 } }));
  git("add", "old.mjs", allowance);
  git("commit", "-qm", "grandfather old JavaScript");
  write(allowance, "{}\n");
  git("add", allowance);
  write(allowance, JSON.stringify({ "old.mjs": { [rule]: 1 } }));
  const result = hook();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /old\.mjs:1:1: typescript-only/);
  assert.equal(git("show", `:${allowance}`), "{}");
});

test("existing JavaScript edits, new TypeScript, and unstaged or ignored JavaScript pass pre-commit", (t) => {
  const { git, write, hook } = fixture(t);
  write("old.jsx", "export const value = 1;\n");
  write(allowance, JSON.stringify({ "old.jsx": { [rule]: 1 } }));
  write(".gitignore", "ignored.js\n");
  git("add", "old.jsx", allowance, ".gitignore");
  git("commit", "-qm", "grandfather old JavaScript");
  write("old.jsx", "export const value = 2;\n");
  write("new.ts", "export const value: number = 3;\n");
  write("unstaged.mjs", "export const value = 4;\n");
  write("ignored.js", "export const value = 5;\n");
  git("add", "old.jsx", "new.ts");
  const result = hook();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("conversion removes the old Allowance before commit and it cannot be restored", (t) => {
  const { git, write, run } = fixture(t);
  write("old.mjs", "export const value = 1;\n");
  const original = JSON.stringify({ "old.mjs": { [rule]: 1 } });
  write(allowance, original);
  git("add", "old.mjs", allowance);
  git("commit", "-qm", "grandfather old JavaScript");
  git("mv", "old.mjs", "old.ts");
  const stale = run("--staged");
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /old\.mjs:.*Remove the allowance entry/);
  write(allowance, "{}\n");
  git("add", allowance);
  assert.equal(run("--staged").status, 0);
  git("commit", "-qm", "convert old JavaScript");
  git("mv", "old.ts", "old.mjs");
  write(allowance, original);
  git("add", allowance);
  const restored = run("--staged");
  assert.equal(restored.status, 1, restored.stderr);
  assert.match(restored.stderr, /old\.mjs:.*allowance grew/);
});

test("copying or moving JavaScript cannot carry its TypeScript-only Allowance", (t) => {
  const { git, write, run } = fixture(t);
  const code = "export const value = 1;\n";
  write("old.js", code);
  write(allowance, JSON.stringify({ "old.js": { [rule]: 1 } }));
  git("add", "old.js", allowance);
  git("commit", "-qm", "grandfather old JavaScript");
  write("copy.js", code);
  git("add", "copy.js");
  const copy = run("--staged");
  assert.equal(copy.status, 1, copy.stderr);
  assert.match(copy.stderr, /copy\.js:.*Use TypeScript/);
  git("rm", "-f", "copy.js");
  git("mv", "old.js", "move.js");
  const transfer = run("--transfer", "old.js", "move.js");
  assert.equal(transfer.status, 1, transfer.stderr);
  write(allowance, JSON.stringify({ "move.js": { [rule]: 1 } }));
  git("add", allowance);
  const move = run("--staged");
  assert.equal(move.status, 1, move.stderr);
  assert.match(move.stderr, /move\.js:.*allowance grew/);
});

test("report lists live JavaScript paths independently of Allowance entries", (t) => {
  const { git, write, run } = fixture(t);
  write(allowance, JSON.stringify({ "gone.js": { [rule]: 1 } }));
  for (const path of ["a.cjs", "b.js", "c.jsx", "d.mjs"]) {
    write(path, "/* JavaScript fixture */\n");
    git("add", path);
  }
  write("untracked.mjs", "/* JavaScript fixture */\n");
  const result = run("--report");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).rules[rule], {
    files: 4,
    violations: 4,
    paths: ["a.cjs", "b.js", "c.jsx", "d.mjs"],
  });
});

test("a conversion can still transfer a max-lines Allowance", (t) => {
  const { cwd, git, write, run } = fixture(t);
  const maxLines = "eslint(max-lines)";
  write("old.mjs", "// existing comment\n".repeat(301));
  write(allowance, JSON.stringify({ "old.mjs": { [rule]: 1, [maxLines]: 1 } }));
  git("add", "old.mjs", allowance);
  git("commit", "-qm", "grandfather old JavaScript");
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, allowance), "utf8")), {
    "new.ts": { [maxLines]: 1 },
    "old.mjs": { [rule]: 1 },
  });
  const shrink = run("--shrink");
  assert.equal(shrink.status, 0, shrink.stderr);
  git("add", allowance);
  const checked = run("--staged");
  assert.equal(checked.status, 0, checked.stderr);
});
