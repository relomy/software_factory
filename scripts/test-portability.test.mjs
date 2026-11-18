// oxlint-disable-next-line import/no-unassigned-import -- Keep fixture Git commands isolated from the invoking hook.
import "../coordinator/test-git-env.mjs";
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
import test from "node:test";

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
  runFile("sh", ["-ec", \`readlink -f "\${file}"\`]);
}
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "test-portability-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of ["package.json", ".oxlintrc.json", ".lintstagedrc"]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
  mkdirSync(join(cwd, "scripts"));
  copyFileSync(
    join(root, "scripts/test-portability.mjs"),
    join(cwd, "scripts/test-portability.mjs")
  );
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"));
  const run = (command, ...args) =>
    spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(cwd, "node_modules/.bin")}:${process.env.PATH}`,
      },
    });
  const git = (...args) => {
    const result = run("git", ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "--quiet");
  return {
    cwd,
    run,
    git,
    write: (source) => writeFileSync(join(cwd, "fixture.test.mjs"), source),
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
  assert.equal(
    [...output.matchAll(/Avoid (?:sed -i|readlink -f) in tests/g)].length,
    4,
    output
  );
  for (const replacement of [
    /fs\.statSync.*0o777/,
    /fs\.readFileSync.*fs\.writeFileSync/,
    /fs\.realpathSync/,
    /Buffer\.from.*base64/,
    /Date arithmetic/,
    /fs\.mkdtempSync.*os\.tmpdir/,
  ]) {
    assert.match(output, replacement);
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
    "fixture"
  );
  write(banned);
  git("add", "fixture.test.mjs");
  write(allowed);
  const result = run("sh", join(root, ".husky/pre-commit"));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /fs\.statSync/);
  assert.equal(git("show", ":fixture.test.mjs"), banned);
  assert.equal(readFileSync(join(cwd, "fixture.test.mjs"), "utf8"), allowed);
});
