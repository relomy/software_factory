// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without python3 or Command Line Tools Git.
// The fixture repository is this repository's own hook setup (husky, lint-staged, prettier, oxlint, the commit subject
// check); the sandbox's setup is `npm ci`, which needs the network and the npm cache.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SandcastlePhaseRunner,
  resolveCommandLineToolsGit,
} from "./sandcastle-runner.mjs";

const repositoryRoot = join(import.meta.dirname, "..");

function commandLineToolsGitAvailable() {
  try {
    resolveCommandLineToolsGit();
    return true;
  } catch {
    return false;
  }
}

function seatbeltAvailable() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" }
    );
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function skipReason() {
  if (!seatbeltAvailable()) return "Seatbelt unavailable";
  if (!commandLineToolsGitAvailable())
    return "Command Line Tools Git unavailable (xcrun resolves Git elsewhere, e.g. Xcode)";
  return false;
}

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }
  ).trim();

// A source repository holding this repository's hook files, with husky run on the host as the operator does:
// `core.hooksPath=.husky/_` is set and the gitignored shims exist in the source only.
async function sourceWithHuskyOnHost(root) {
  const source = join(root, "app");
  await mkdir(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  for (const path of [
    "package.json",
    "package-lock.json",
    ".lintstagedrc",
    ".oxlintrc.json",
    "scripts/test-portability.mjs",
    ".prettierrc",
    ".husky/commit-msg",
    ".husky/pre-commit",
    "scripts/check-commit-subject.sh",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await cp(join(repositoryRoot, path), join(source, path));
  }
  await writeFile(join(source, ".gitignore"), "node_modules/\n.sandcastle/\n");
  git(source, "add", ".");
  // Fixture setup (no hooks exist yet): this is not a hook bypass.
  git(source, "commit", "--quiet", "--no-verify", "-m", "fixture");
  execFileSync(
    process.execPath,
    [join(repositoryRoot, "node_modules/husky/bin.js")],
    { cwd: source, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" }
  );
  assert.equal(git(source, "config", "--get", "core.hooksPath"), ".husky/_");
  return source;
}

test(
  "a commit in the model sandbox runs commit-msg and lint-staged, because the coordinator copied husky's generated hooks",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-sandbox-hooks-test-"))
    );
    let runner;
    try {
      const source = await sourceWithHuskyOnHost(root);
      const head = git(source, "rev-parse", "main");
      const codexHome = join(root, "codex-home");
      await mkdir(codexHome, { mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
      runner = new SandcastlePhaseRunner({
        task: { id: "sandbox-hooks", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/sandbox-hooks",
        model: "none",
        codexHome,
        // `npm ci` runs `prepare` (husky), whose config write the sandbox denies: it must not undo the copy.
        setup: ["npm ci"],
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const recorded = [];
      await runner.open(undefined, head, {
        recordSandboxHooks: async (outcome) => recorded.push(outcome),
      });
      assert.equal(recorded[0].outcome, "copied", JSON.stringify(recorded));
      assert.equal(recorded[0].directory, ".husky/_");

      const sandbox = runner.sandbox;
      await sandbox.exec(`printf 'debugger;\\n' > probe.js`);
      await sandbox.exec("git add probe.js");
      const commit = (subject) =>
        sandbox.exec(
          `git -c user.name=T -c user.email=t@example.com commit -m '${subject}'`
        );

      const lintRejected = await commit("feat: add probe file");
      assert.notEqual(lintRejected.exitCode, 0);
      assert.match(
        `${lintRejected.stdout}${lintRejected.stderr}`,
        /no-debugger/
      );

      await sandbox.exec(`printf 'export const   a  =  {b:1}\\n' > probe.js`);
      await sandbox.exec("git add probe.js");

      const rejected = await commit("bad subject here");
      assert.notEqual(rejected.exitCode, 0, rejected.stdout);
      assert.match(
        `${rejected.stdout}${rejected.stderr}`,
        /commit subject must match/
      );

      const accepted = await commit("feat: add probe file");
      assert.equal(
        accepted.exitCode,
        0,
        `${accepted.stdout}${accepted.stderr}`
      );
      // lint-staged ran prettier on the staged file before the commit was made.
      assert.equal(
        (await sandbox.exec("git show HEAD:probe.js")).stdout,
        "export const a = { b: 1 };\n"
      );
      // The host-side copy is ignored, so it did not dirty the worktree, and the source's config is untouched.
      assert.equal((await sandbox.exec("git status --porcelain")).stdout, "");
      assert.equal(
        git(source, "config", "--get", "core.hooksPath"),
        ".husky/_"
      );
      assert.equal(git(source, "config", "--get", "core.bare"), "false");
    } finally {
      if (runner) await runner.close({ discard: true });
      await rm(root, { recursive: true, force: true });
    }
  }
);
