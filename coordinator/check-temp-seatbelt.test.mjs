// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without python3 or Command Line Tools Git.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCommandLineToolsGit } from "./host-git-tool.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

// GitHub macOS runners ship Git via Xcode, not Command Line Tools, so the runner's default resolver throws there.
function commandLineToolsGitAvailable() {
  try {
    resolveCommandLineToolsGit();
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

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }
  ).trim();

// A python child that clears its environment and runs from "/" like capture_workflow's provider command.
const scrubbedChild = (code) =>
  `cd / && env -i PATH="$PATH" python3 -c ${JSON.stringify(code)}`;

test(
  "a check whose child clears its environment can create temp files, but cannot write outside the task area and /tmp",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-check-temp-test-"))
    );
    let runner;
    try {
      const source = join(root, "app");
      const codexHome = join(root, "codex-home");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      const head = git(source, "rev-parse", "main");
      await mkdir(codexHome, { mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });

      const outside = join(root, "outside.txt");
      runner = new SandcastlePhaseRunner({
        task: { id: "check-temp", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/check-temp",
        model: "none",
        codexHome,
        checks: [
          scrubbedChild(
            "import tempfile; d = tempfile.TemporaryDirectory(prefix='factory-'); open(d.name + '/f', 'w').write('x'); d.cleanup()"
          ),
          `sh -c "! touch ${outside} 2>/dev/null"`,
          'sh -c "! touch /var/tmp/factory-check-temp-denied 2>/dev/null"',
          // The /usr/bin/git shim of a child with a scrubbed PATH must not write its xcrun cache noise to stderr.
          `sh -c 'test -z "$(env -i PATH=/usr/bin:/bin git rev-parse HEAD 2>&1 >/dev/null)"'`,
        ],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const result = await runner.run("checks", { currentHead: head });
      assert.equal(result.result, "passed", JSON.stringify(result.findings));
      // The model-phase sandbox on the same worktree cannot list, let alone write, the host /tmp.
      const listing = await runner.sandbox.exec("ls /tmp");
      assert.notEqual(listing.exitCode, 0);
      assert.match(listing.stderr, /Operation not permitted/);
      await assert.rejects(stat(outside), { code: "ENOENT" });
      await assert.rejects(stat("/var/tmp/factory-check-temp-denied"), {
        code: "ENOENT",
      });
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
