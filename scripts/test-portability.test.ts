// oxlint-disable-next-line import/no-unassigned-import -- Keep fixture Git commands isolated from the invoking hook.
import "../coordinator/test-git-env.ts";
import {
  exemptCopiedAssertions,
  ratchetModulePaths,
} from "../coordinator/hook-fixture-source.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { withoutBaseVariables } from "./test-support/ratchet-rule-fixture.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

const root = join(import.meta.dirname, "..");
const allowed = `
import { exec, execFileSync, spawn as start } from "node:child_process";
execFileSync("sed", ["-n", "p", "file"]);
execFileSync("sed", ["-e", "-i", "file"]);
execFileSync("readlink", ["--", "-f"]);
execFileSync("readlink", ["file"]);
execFileSync("git", ["status"]);
start("sh", [".husky/pre-commit"]);
start("/usr/bin/sandbox-exec", ["-p", "(version 1)", "/usr/bin/true"]);
exec("echo 'stat; date' && git status");
exec("cat <<'EOF'\\ndate\\nEOF");
exec("command -v stat");
exec("for utility in date stat; do echo \\"$utility\\"; done");
export function dynamic(command, shell) {
  exec(command);
  start("printf; date", { [shell]: true });
}
export function inspect(spawn) { return spawn("stat"); }
export const text = "stat; sed -i; readlink -f; date; mktemp; base64";
`;
const banned = `
import { exec, execSync, execFile as runFile, execFileSync, spawn } from "node:child_process";
import * as child from "child_process";
export function launch(file) {
  runFile("/usr/bin/stat", [file]);
  execFileSync("sed", ["-i", "s/a/b/", file]);
  spawn("readlink", ["-fn", file]);
  child.spawnSync("/bin/sh", ["-c", 'printf "file" | base64 -d']);
  execSync("git status && date +%s");
  exec(\`mktemp "\${file}"\`);
  child.spawnSync("sed -i s/a/b/", [file], { shell: true });
  exec('echo "$(date)"');
  exec("readlink 2>&1 -f file");
  exec("{ mktemp; }");
  exec("if true; then :; elif stat file; then :; fi");
  exec("command -p date");
  exec("sh -o errexit -c 'stat file'");
  exec("date; date");
  runFile("sh", ["-ec", \`readlink -f "\${file}"\`]);
}
`;

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "test-portability-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of [
    "package.json",
    ".oxlintrc.json",
    "lint-staged.config.mts",
    "tsconfig.scripts.json",
  ]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
  mkdirSync(join(cwd, "scripts"));
  // `npm run lint` also runs the ratchet; the fixture needs its files and an empty allowance.
  for (const file of [
    "test-portability.ts",
    "standards-rules.ts",
    "dependency-cruiser.config.ts",
    "package.json",
    ...ratchetModulePaths(root).map((path) => path.replace("scripts/", "")),
    "tsconfig.json",
  ]) {
    copyFileSync(join(root, "scripts", file), join(cwd, "scripts", file));
  }
  writeFileSync(join(cwd, "scripts/ratchet-allowance.json"), "{}\n");
  exemptCopiedAssertions(cwd, root);
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"));
  const run = (command: string, ...args: string[]) =>
    spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...withoutBaseVariables(),
        PATH: `${join(cwd, "node_modules/.bin")}:${process.env.PATH}`,
      },
    });
  const gitAssertingSuccess = (...args: string[]) => {
    const result = run("git", ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  createScratchRepo(cwd);
  return {
    cwd,
    run,
    git: gitAssertingSuccess,
    write: (source: string) =>
      writeFileSync(join(cwd, "fixture.test.mjs"), source),
  };
}

test("npm run lint allows portable commands and blocks test utility launches", (t) => {
  const { cwd, run, write } = fixture(t);
  writeFileSync(join(cwd, "production.mjs"), banned);
  write(allowed);
  const pass = run("npm", "run", "lint");
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  write(banned);
  const fail = run("npm", "run", "lint");
  assert.equal(fail.status, 1, fail.stdout + fail.stderr);
  const output = fail.stdout + fail.stderr;
  for (const [diagnostic, count] of [
    [/Avoid stat in tests\. Use fs\.statSync.*0o777/g, 3],
    [
      /Avoid sed -i in tests\. Read, replace, and write with fs\.readFileSync and fs\.writeFileSync/g,
      2,
    ],
    [/Avoid readlink -f in tests\. Resolve the path with fs\.realpathSync/g, 3],
    [
      /Avoid base64 in tests\. Decode with Buffer\.from using the base64 encoding/g,
      1,
    ],
    [/Avoid date in tests\. Use Date arithmetic/g, 4],
    [
      /Avoid mktemp in tests\. Use fs\.mkdtempSync with a prefix under os\.tmpdir/g,
      2,
    ],
  ] as [RegExp, number][]) {
    assert.equal([...output.matchAll(diagnostic)].length, count, output);
  }
});

test("pre-commit rejects a staged violation obscured by an unstaged edit", (t) => {
  const { cwd, run, git, write } = fixture(t);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  const staged =
    'import { execFileSync } from "node:child_process";\nexecFileSync("stat", ["file"]);\n';
  const unstaged = staged.replace('"stat"', '"git"');
  write(staged);
  git("add", "fixture.test.mjs");
  write(unstaged);
  const result = run("sh", join(root, ".husky/pre-commit"));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /fs\.statSync/);
  assert.equal(git("show", ":fixture.test.mjs"), staged);
  assert.equal(readFileSync(join(cwd, "fixture.test.mjs"), "utf8"), unstaged);
});
