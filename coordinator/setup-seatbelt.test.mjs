// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Shows the repo's setup running in the model sandbox through the production path: sequential in file order,
// visible to later execs on the shared worktree, and a failing command failing the open with nothing left open.
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without Command Line Tools Git.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { resolveCommandLineToolsGit } from "./host-git-tool.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { openTaskSandboxes } from "./task-sandboxes.mjs";

function skipReason() {
  if (process.platform !== "darwin") return "Seatbelt unavailable";
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" }
    );
  } catch {
    return "Seatbelt unavailable";
  }
  try {
    resolveCommandLineToolsGit();
  } catch {
    return "Command Line Tools Git unavailable (xcrun resolves Git elsewhere, e.g. Xcode)";
  }
  return false;
}

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }
  ).trim();

test(
  "the agent zsh heredoc probe writes and reads back content under Seatbelt",
  { skip: skipReason() },
  async () => {
    await withRunner([], async ({ runner }) => {
      await runner.open();
      // Calls the probe directly: only a real Seatbelt sandbox (macOS) can show it passing end to end.
      const tempDirectory = await runner.createAgentTempDirectory();
      try {
        await runner.probeAgentSandbox(tempDirectory);
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    });
  }
);

test(
  "a zsh heredoc works under Seatbelt with the env the agent phase passes to the model",
  { skip: skipReason() },
  async () => {
    await withRunner([], async ({ runner, head }) => {
      await runner.open();
      // macOS-only real-sandbox seam: only Seatbelt denies the default zsh temp prefix, so the production
      // run path supplies the agent env and a real zsh in the same sandbox exercises it.
      const sandbox = runner.sandbox;
      let agentEnv;
      let heredoc;
      sandbox.run = async ({ agent }) => {
        agentEnv = agent.env;
        const env = Object.entries(agentEnv ?? {})
          .map(([name, value]) => `${name}='${value}'`)
          .join(" ");
        heredoc = await sandbox.exec(
          `${env} zsh -c 'cat <<EOF\nfactory-heredoc\nEOF'`
        );
        return {
          stdout:
            '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
          commits: [],
          iterations: [{}],
        };
      };
      await runner.run("implementation", {
        currentHead: head,
        phaseAttempt: 1,
      });
      assert.ok(agentEnv?.TMPDIR, "the agent phase passes a TMPDIR");
      assert.equal(heredoc.stderr, "");
      assert.equal(heredoc.exitCode, 0);
      assert.equal(heredoc.stdout.trim(), "factory-heredoc");
    });
  }
);

// Setup output must be gitignored, as a real repo's `node_modules` or `.venv` is.
async function withRunner(setup, body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-setup-seatbelt-test-"))
  );
  let runner;
  try {
    const source = join(root, "app");
    const diagnosticsDirectory = join(root, "diagnostics");
    const codexHome = join(root, "codex-home");
    await mkdir(source);
    git(source, "init", "--quiet", "--initial-branch=main");
    await writeFile(
      join(source, ".gitignore"),
      ".sandcastle/\norder.log\nsetup.marker\n"
    );
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "fixture");
    const head = git(source, "rev-parse", "main");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    runner = new SandcastlePhaseRunner({
      task: { id: "setup-seatbelt", request: "x", input: { head } },
      repositoryPath: source,
      branch: "factory/setup-seatbelt",
      model: "none",
      codexHome,
      checks: ["true"],
      setup,
      runId: "test-run-id",
      diagnosticsDirectory,
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
    });
    await body({ runner, source, head });
  } finally {
    if (runner) await runner.close();
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "setup commands run sequentially in file order and their files are visible to later execs on the shared worktree",
  { skip: skipReason() },
  async () => {
    await withRunner(
      [
        // The first is slower: parallel execution (Sandcastle 0.14.0 hooks) would write "second" first.
        "sleep 1 && echo first >> order.log",
        "echo second >> order.log",
        "echo ran > setup.marker",
        "echo setup stdout; echo setup stderr >&2",
      ],
      async ({ runner }) => {
        await runner.open();
        const setupPrefix = `setup-seatbelt-setup-model-run-test-run-id-pid-${process.pid}-attempt-001-command-04`;
        const files = await readdir(runner.diagnosticsDirectory);
        assert.ok(files.includes(`${setupPrefix}.events.jsonl`));
        assert.ok(files.includes(`${setupPrefix}.stdout`));
        assert.ok(files.includes(`${setupPrefix}.stderr`));
        const setupRecord = JSON.parse(
          await readFile(
            join(runner.diagnosticsDirectory, `${setupPrefix}.json`),
            "utf8"
          )
        );
        assert.equal(setupRecord.exitCode, 0);
        assert.equal(setupRecord.runId, "test-run-id");
        assert.equal(setupRecord.coordinatorPid, process.pid);
        assert.match(
          await readFile(
            join(runner.diagnosticsDirectory, `${setupPrefix}.stderr`),
            "utf8"
          ),
          /setup stderr/
        );
        const setupEvents = (
          await readFile(
            join(runner.diagnosticsDirectory, `${setupPrefix}.events.jsonl`),
            "utf8"
          )
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.deepEqual(
          setupEvents.map(({ event }) => event),
          ["started", "finished"]
        );
        assert.equal(
          (await stat(runner.diagnosticsDirectory)).mode & 0o777,
          0o700
        );
        for (const extension of ["events.jsonl", "stdout", "stderr", "json"]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect one fixture artifact at a time.
          const info = await stat(
            join(runner.diagnosticsDirectory, `${setupPrefix}.${extension}`)
          );
          assert.equal(info.mode & 0o777, 0o600);
        }
        const order = await runner.sandbox.exec("cat order.log");
        assert.equal(order.stdout, "first\nsecond\n");
        const marker = await runner.sandbox.exec("cat setup.marker");
        assert.equal(marker.stdout.trim(), "ran");
        // The checks sandbox shares the worktree, so it sees the same files, and runs the setup again itself.
        await runner.taskSandboxes.withChecks(async (checks) => {
          assert.equal(
            (await checks.exec("cat setup.marker")).stdout.trim(),
            "ran"
          );
          assert.equal(
            (await checks.exec("cat order.log")).stdout,
            "first\nsecond\nfirst\nsecond\n"
          );
        });
      }
    );
  }
);

test(
  "a setup command over its time limit fails the open, the process is stopped, and nothing is left open",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-setup-timeout-test-"))
    );
    try {
      const source = join(root, "app");
      await mkdir(source);
      git(source, "init", "--quiet", "--initial-branch=main");
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      const head = git(source, "rev-parse", "main");
      const marker = `factory-setup-timeout-${process.pid}`;
      const started = Date.now();
      await assert.rejects(
        openTaskSandboxes({
          createWorktree,
          worktree: {
            cwd: source,
            branch: "factory/timeout",
            baseBranch: head,
          },
          sandboxProvider: seatbelt,
          optionsFor: () => ({}),
          setupCommands: [`sleep 30 # ${marker}`],
          setupTimeoutMs: 500,
        }),
        (error) => {
          assert.equal(error.setupFailure.timedOut, true);
          assert.match(
            error.message,
            /timed out in the model sandbox after 500ms/
          );
          return true;
        }
      );
      assert.ok(Date.now() - started < 15_000);
      assert.equal(
        git(source, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
        1
      );
      // Closing the sandbox stopped the command rather than leaving it running on the host.
      let running = true;
      for (let attempt = 0; attempt < 20 && running; attempt += 1) {
        try {
          execFileSync("pgrep", ["-f", marker], { stdio: "ignore" });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await new Promise((resolve) => setTimeout(resolve, 250));
        } catch {
          running = false;
        }
      }
      assert.equal(running, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  "a failing setup command preserves the failure and retains the native worktree under uncertainty",
  { skip: skipReason() },
  async () => {
    await withRunner(
      [
        "echo ok >> order.log",
        "echo broken >&2; exit 7",
        "echo never >> order.log",
      ],
      async ({ runner, source }) => {
        await assert.rejects(runner.open(), (error) => {
          assert.match(error.message, /exit code 7/);
          assert.match(error.message, /exit 7/);
          assert.deepEqual(error.setupFailure, {
            command: "echo broken >&2; exit 7",
            exitCode: 7,
            timedOut: false,
            output: "broken",
          });
          return true;
        });
        assert.equal(runner.sandbox, undefined);
        assert.equal(runner.taskSandboxes, undefined);
        // Unconfirmed descendants may still use the native task worktree.
        assert.equal(
          git(source, "worktree", "list", "--porcelain")
            .split("\n")
            .filter((line) => line.startsWith("worktree ")).length,
          2
        );
      }
    );
  }
);
